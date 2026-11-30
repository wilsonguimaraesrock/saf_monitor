import { NextRequest, NextResponse } from 'next/server';
import { fetchCsatResponses, getCsatMetrics } from '@/integrations/chatwoot';
import {
  getActiveConversationIds,
  type ConversationOrigin,
} from '@/repository/activeConversations';

export const dynamic = 'force-dynamic';

const BASE_URL   = process.env.CHATWOOT_BASE_URL?.replace(/\/$/, '');
const ACCOUNT_ID = process.env.CHATWOOT_ACCOUNT_ID ?? '1';
const TOKEN      = process.env.CHATWOOT_API_TOKEN;

export interface BacklogConversation {
  id: number;
  source: string | null;
  contactName: string;
  contactPhone: string;
  assigneeName: string | null;
  labels: string[];
  status: string;
  createdAt: number;   // Unix timestamp
  csatRating: number | null;
  csatFeedback: string | null;
  chatwootUrl: string;
  unidade: string;
  departamento: string;
  subdepartamento: string;
  assunto: string;
  origem: ConversationOrigin;
}

type BotData = Pick<BacklogConversation, 'unidade' | 'departamento' | 'subdepartamento' | 'assunto'>;

type RawMessage = {
  id: number;
  content: string | null;
  created_at: number;
  message_type: number; // 0=incoming, 1=outgoing, 2=activity
};

function parseBotMessage(content: string): BotData {
  const field = (name: string) => {
    const m = content.match(new RegExp(`\\*${name}:\\*\\s*(.+?)(?:\\n|$)`, 'i'));
    return m?.[1]?.trim() ?? '';
  };
  return {
    unidade:         field('Unidade'),
    departamento:    field('Departamento'),
    subdepartamento: field('Subdepartamento'),
    assunto:         field('Assunto'),
  };
}

/**
 * Classificação do menu do WhatsApp direto da conversa.
 *
 * O bot do menu grava unidade/departamento/subdepartamento/assunto em
 * `custom_attributes` de cada conversa — é o formato atual e vem de graça no
 * payload da listagem. Antes ele também repetia esses campos num bloco de texto
 * na primeira mensagem (`*Assunto:* ...`), e é isso que `fetchBotData` lê, uma
 * chamada extra por conversa. Hoje só as conversas antigas têm esse bloco, então
 * ler daqui primeiro conserta a classificação das recentes e elimina a maior
 * parte das chamadas ao Chatwoot.
 */
function botDataFromAttributes(attrs?: Record<string, string>): BotData | null {
  const unidade         = attrs?.unitName?.trim() ?? '';
  const departamento    = attrs?.departmentName?.trim() ?? '';
  const subdepartamento = attrs?.subdepartmentName?.trim() ?? '';
  const assunto         = attrs?.subjectName?.trim() ?? '';
  if (!unidade && !departamento && !subdepartamento && !assunto) return null;
  return { unidade, departamento, subdepartamento, assunto };
}

async function fetchBotData(convId: number): Promise<BotData> {
  const empty: BotData = { unidade: '', departamento: '', subdepartamento: '', assunto: '' };
  try {
    const data = await cwFetch<{ payload: RawMessage[] }>(`/conversations/${convId}/messages`);
    const first = (data?.payload ?? [])
      .filter((m) => m.content?.trim() && m.message_type !== 2)
      .sort((a, b) => a.created_at - b.created_at)[0];
    return first ? parseBotMessage(first.content!) : empty;
  } catch {
    return empty;
  }
}

async function runConcurrently<T>(tasks: (() => Promise<T>)[], limit: number): Promise<T[]> {
  const results: T[] = new Array(tasks.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < tasks.length) {
      const i = cursor++;
      results[i] = await tasks[i]();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return results;
}

async function cwFetch<T>(path: string): Promise<T> {
  if (!BASE_URL || !TOKEN) throw new Error('Chatwoot não configurado');
  const res = await fetch(`${BASE_URL}/api/v1/accounts/${ACCOUNT_ID}${path}`, {
    headers: { api_access_token: TOKEN! },
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(`Chatwoot ${path} → ${res.status}`);
  return res.json() as Promise<T>;
}

type RawConv = {
  id: number;
  status: string;
  created_at: number;
  meta: {
    sender: { name: string; phone_number: string };
    assignee: { name: string } | null;
  };
  labels: string[];
  custom_attributes?: Record<string, string>;
};

async function fetchConversationsForStatus(
  inboxId: number,
  teamId: number,
  status: string,
  since: number,
  until: number,
  maxPages = 6
): Promise<RawConv[]> {
  const all: RawConv[] = [];

  for (let page = 1; page <= maxPages; page++) {
    const data = await cwFetch<{ data: { payload: RawConv[] } }>(
      `/conversations?status=${status}&inbox_id=${inboxId}&team_id=${teamId}&sort_by=created_at_desc&page=${page}`
    );
    const payload = data?.data?.payload ?? [];
    if (payload.length === 0) break;

    const inRange = payload.filter((c) => c.created_at >= since && c.created_at < until);
    all.push(...inRange);

    // Como sort_by=created_at_desc ordena por data de criação decrescente,
    // quando o item mais antigo da página já for anterior a `since` podemos parar.
    const oldest = payload[payload.length - 1]?.created_at ?? 0;
    if (oldest < since) break;
  }

  return all;
}

function isValidYmd(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const inboxId    = Number(searchParams.get('inboxId'));
  const teamId     = Number(searchParams.get('teamId')) || 0;
  const monthParam = searchParams.get('month'); // "YYYY-MM"
  const startParam = searchParams.get('start'); // "YYYY-MM-DD"
  const endParam   = searchParams.get('end');   // "YYYY-MM-DD"

  if (!inboxId || !teamId) {
    return NextResponse.json({ error: 'inboxId e teamId obrigatórios' }, { status: 400 });
  }

  let since: number;
  let until: number;
  let resolvedMonth: string | null = null;
  let isCustomRange = false;

  if (startParam || endParam) {
    if (!startParam || !endParam || !isValidYmd(startParam) || !isValidYmd(endParam) || startParam > endParam) {
      return NextResponse.json({ error: 'Período de datas inválido.' }, { status: 400 });
    }
    isCustomRange = true;
    since = Math.floor(new Date(`${startParam}T00:00:00-03:00`).getTime() / 1000);
    until = Math.floor(new Date(`${endParam}T23:59:59-03:00`).getTime() / 1000) + 1;
  } else {
    const now = new Date();
    let year = now.getUTCFullYear();
    let month = now.getUTCMonth(); // 0-indexed

    if (monthParam) {
      if (!/^\d{4}-\d{2}$/.test(monthParam)) {
        return NextResponse.json({ error: 'Mês inválido.' }, { status: 400 });
      }
      const [y, m] = monthParam.split('-').map(Number);
      if (m < 1 || m > 12) {
        return NextResponse.json({ error: 'Mês inválido.' }, { status: 400 });
      }
      year = y;
      month = m - 1;
    }

    since = Math.floor(Date.UTC(year, month, 1) / 1000);
    until = Math.floor(Date.UTC(year, month + 1, 1) / 1000);
    resolvedMonth = `${year}-${String(month + 1).padStart(2, '0')}`;
  }

  try {
    // Fetch conversations for all relevant statuses in parallel
    const [resolved, open, pending, snoozed] = await Promise.all([
      fetchConversationsForStatus(inboxId, teamId, 'resolved', since, until, 30),
      fetchConversationsForStatus(inboxId, teamId, 'open', since, until, 10),
      fetchConversationsForStatus(inboxId, teamId, 'pending', since, until, 5),
      fetchConversationsForStatus(inboxId, teamId, 'snoozed', since, until, 5),
    ]);

    const allConversations = [...resolved, ...open, ...pending, ...snoozed];

    // Deduplicate by id
    const convMap = new Map<number, RawConv>();
    for (const c of allConversations) convMap.set(c.id, c);

    // CSAT do mês. `since` + `until` juntos são obrigatórios: só com `since` o
    // Chatwoot ignora o filtro e devolve o histórico inteiro da mais antiga
    // para a mais nova — as avaliações do mês ficavam nas últimas páginas.
    const csatMap = new Map<number, { rating: number; feedback: string | null }>();
    for (const r of await fetchCsatResponses({ inboxId, teamId, since, until })) {
      csatMap.set(r.conversationId, { rating: r.rating, feedback: r.feedback });
    }

    // Build sorted conversation list
    const convArray = Array.from(convMap.values())
      .filter((c) => c.created_at >= since && c.created_at < until)
      .sort((a, b) => b.created_at - a.created_at);

    // Classificação do menu: preferir custom_attributes (formato atual, já no
    // payload) e só buscar a primeira mensagem das conversas antigas que não
    // têm os atributos. Antes era uma chamada por conversa, sempre.
    const botDataList = await runConcurrently(
      convArray.map((c) => async () =>
        botDataFromAttributes(c.custom_attributes) ?? (await fetchBotData(c.id))
      ),
      10
    );
    const activeConversationIds = await getActiveConversationIds(convArray.map((c) => c.id));

    const conversations: BacklogConversation[] = convArray.map((c, i) => {
      const csat = csatMap.get(c.id);
      const bot  = botDataList[i];
      const source = c.custom_attributes?.source?.trim().toLowerCase() ?? null;
      const isAtivo =
        activeConversationIds.has(c.id) ||
        source === 'saf-monitor' ||
        (c.labels ?? []).includes('ativa');
      return {
        id:              c.id,
        source,
        contactName:     c.meta?.sender?.name ?? '—',
        contactPhone:    c.meta?.sender?.phone_number ?? '',
        assigneeName:    c.meta?.assignee?.name ?? null,
        labels:          c.labels ?? [],
        status:          c.status,
        createdAt:       c.created_at,
        csatRating:      csat?.rating ?? null,
        csatFeedback:    csat?.feedback ?? null,
        chatwootUrl:     `${BASE_URL}/app/accounts/${ACCOUNT_ID}/conversations/${c.id}`,
        unidade:         bot.unidade,
        departamento:    bot.departamento,
        subdepartamento: bot.subdepartamento,
        assunto:         bot.assunto,
        origem:          isAtivo ? 'ativo' : 'receptivo',
      };
    });

    // CSAT do mês pela data da avaliação — inclui conversas abertas em meses
    // anteriores e avaliadas neste, que não aparecem na listagem acima.
    const csatMonth = await getCsatMetrics({ inboxId, teamId, since, until });

    return NextResponse.json({
      conversations,
      csatMonth,
      month: resolvedMonth,
      startDate: isCustomRange ? startParam : null,
      endDate: isCustomRange ? endParam : null,
    });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 502 });
  }
}
