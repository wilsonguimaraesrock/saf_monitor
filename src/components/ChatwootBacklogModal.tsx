'use client';

import { useEffect, useState, useCallback, useMemo } from 'react';
import {
  X,
  Calendar,
  FileSpreadsheet,
  FileDown,
  Sparkles,
  Check,
  MessageSquare,
  Star,
  UserX,
  CheckCircle2,
  Clock,
  Loader2,
  Search,
  Filter,
} from 'lucide-react';
import { clsx } from 'clsx';
import type { BacklogConversation } from '@/app/api/chatwoot/backlog/route';
import { ChatwootConversationModal } from './ChatwootConversationModal';
import type { ChatwootConversation } from '@/integrations/chatwoot';
import { ConversationOriginBadge } from './ConversationOriginBadge';
import { formatMonth, getLast12Months } from '@/lib/month';
import {
  exportBacklogCsv,
  exportBacklogPdf,
  type BacklogExportPayload,
} from '@/lib/exportUtils';

interface CsatStat { avg: number | null; total: number }

interface Props {
  inboxId: number | null;
  teamId: number;
  inboxName?: string;
  sectorName?: string;
  /** Mês selecionado na página, "YYYY-MM" — o modal abre já nesse mês */
  initialMonth?: string;
  onClose: () => void;
}

const STATUS_MAP: Record<string, { label: string; cls: string; icon: React.ReactNode }> = {
  resolved: {
    label: 'Resolvido',
    cls:   'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400',
    icon:  <CheckCircle2 size={11} />,
  },
  open: {
    label: 'Aberto',
    cls:   'bg-blue-100 text-blue-700 dark:bg-blue-950/60 dark:text-blue-400',
    icon:  <MessageSquare size={11} />,
  },
  pending: {
    label: 'Pendente',
    cls:   'bg-amber-100 text-amber-700 dark:bg-amber-950/60 dark:text-amber-400',
    icon:  <Clock size={11} />,
  },
  snoozed: {
    label: 'Pausado',
    cls:   'bg-gray-100 text-gray-500 dark:bg-slate-800 dark:text-slate-400',
    icon:  <Clock size={11} />,
  },
};

function StarRating({ rating }: { rating: number | null }) {
  if (rating === null) return <span className="text-gray-300 dark:text-slate-700">—</span>;
  const stars = Math.round(rating);
  return (
    <span className="inline-flex items-center gap-0.5" title={`Nota ${rating}`}>
      {[1, 2, 3, 4, 5].map((s) => (
        <Star
          key={s}
          size={12}
          className={s <= stars ? 'text-amber-400 fill-amber-400' : 'text-gray-200 dark:text-slate-700'}
        />
      ))}
      <span className="ml-1 text-xs text-gray-500 dark:text-slate-400">{rating}</span>
    </span>
  );
}

function formatDate(ts: number) {
  return new Date(ts * 1000).toLocaleString('pt-BR', {
    day: '2-digit', month: '2-digit',
    hour: '2-digit', minute: '2-digit',
  });
}

function formatDateExport(ts: number) {
  return new Date(ts * 1000).toLocaleString('pt-BR', {
    day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  });
}

function formatBrYmd(ymd: string): string {
  const [y, m, d] = ymd.split('-');
  return `${d}/${m}/${y}`;
}

function monthRangeYmd(ym: string): { start: string; end: string } {
  const [y, m] = ym.split('-').map(Number);
  const lastDay = new Date(y, m, 0).getDate();
  return {
    start: `${ym}-01`,
    end: `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`,
  };
}

function formatDeptoKey(c: Pick<BacklogConversation, 'departamento' | 'subdepartamento'>): string {
  if (!c.departamento && !c.subdepartamento) return '';
  if (c.departamento && c.subdepartamento) return `${c.departamento} · ${c.subdepartamento}`;
  return c.departamento || c.subdepartamento;
}

// Minimal ChatwootConversation for the modal
function toModalConversation(c: BacklogConversation): ChatwootConversation {
  return {
    id: c.id,
    source:         c.source,
    origem:         c.origem,
    prioridade:     null,
    complexidade:   null,
    contactName:    c.contactName,
    contactPhone:   c.contactPhone,
    unitName:       c.unidade,
    labels:         c.labels,
    assigneeId:     null,
    assigneeName:   c.assigneeName,
    lastMessage:    '',
    waitingSinceSec: 0,
    chatwootUrl:    c.chatwootUrl,
  };
}

export function ChatwootBacklogModal({
  inboxId,
  teamId,
  inboxName,
  sectorName,
  onClose,
  initialMonth,
}: Props) {
  const baseMonths = useMemo(() => getLast12Months(), []);
  const initialYm = /^\d{4}-\d{2}$/.test(initialMonth ?? '')
    ? initialMonth!
    : baseMonths[0];
  const availableMonths = useMemo(
    () => (baseMonths.includes(initialYm) ? baseMonths : [initialYm, ...baseMonths]),
    [baseMonths, initialYm]
  );

  // Filtro de período (idêntico ao /dashboard: meses rápidos + Datas Livres)
  const [periodMode, setPeriodMode]       = useState<'month' | 'custom'>('month');
  const [selectedMonth, setSelectedMonth] = useState<string>(initialYm);
  const [showCustomDates, setShowCustomDates] = useState<boolean>(false);
  const [customStart, setCustomStart]     = useState<string>(() => monthRangeYmd(initialYm).start);
  const [customEnd, setCustomEnd]         = useState<string>(() => monthRangeYmd(initialYm).end);
  const [appliedStart, setAppliedStart]   = useState<string>('');
  const [appliedEnd, setAppliedEnd]       = useState<string>('');
  const [dateError, setDateError]         = useState<string>('');

  const [conversations, setConversations] = useState<BacklogConversation[]>([]);
  const [csatMonth, setCsatMonth] = useState<CsatStat | null>(null);
  const [loading, setLoading]   = useState(false);
  const [error, setError]       = useState('');
  const [selected, setSelected] = useState<ChatwootConversation | null>(null);
  const [exportFeedback, setExportFeedback] = useState<{ kind: 'success' | 'error'; message: string } | null>(null);

  // Filtros locais do backlog
  const [filterEscola,  setFilterEscola]  = useState('');
  const [filterDepto,   setFilterDepto]   = useState('');
  const [filterAssunto, setFilterAssunto] = useState('');
  const [filterStatus,  setFilterStatus]  = useState('');
  const [filterOrigem,  setFilterOrigem]  = useState('');
  const [filterAgent,   setFilterAgent]   = useState('');

  const periodLabel = useMemo(() => {
    if (periodMode === 'custom' && appliedStart && appliedEnd) {
      return `${formatBrYmd(appliedStart)} a ${formatBrYmd(appliedEnd)}`;
    }
    return formatMonth(selectedMonth);
  }, [periodMode, appliedStart, appliedEnd, selectedMonth]);

  const fetchBacklog = useCallback(async () => {
    // Sem inbox não há o que buscar — mas dizer isso é essencial: antes esta
    // saída silenciosa caía na tela de "nenhuma conversa encontrada", sem
    // requisição, sem erro e sem spinner, indistinguível de um mês vazio.
    if (!inboxId) {
      setError('Inbox do Chatwoot não identificada para este setor — recarregue a página.');
      return;
    }
    setLoading(true);
    setError('');
    try {
      const periodQuery =
        periodMode === 'custom' && appliedStart && appliedEnd
          ? `start=${encodeURIComponent(appliedStart)}&end=${encodeURIComponent(appliedEnd)}`
          : `month=${encodeURIComponent(selectedMonth)}`;
      const res = await fetch(
        `/api/chatwoot/backlog?inboxId=${inboxId}&teamId=${teamId}&${periodQuery}`,
        { cache: 'no-store' }
      );
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error ?? `Erro ${res.status}`);
      }
      const data = await res.json();
      setConversations(data.conversations ?? []);
      setCsatMonth(data.csatMonth ?? null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [inboxId, teamId, periodMode, selectedMonth, appliedStart, appliedEnd]);

  useEffect(() => { void fetchBacklog(); }, [fetchBacklog]);

  // Escape closes
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape' && !selected) onClose();
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose, selected]);

  // Body scroll lock
  useEffect(() => {
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = ''; };
  }, []);

  function handleSelectMonth(m: string) {
    setDateError('');
    setShowCustomDates(false);
    setPeriodMode('month');
    setSelectedMonth(m);
    const range = monthRangeYmd(m);
    setCustomStart(range.start);
    setCustomEnd(range.end);
  }

  function handleApplyCustomDates() {
    if (!customStart || !customEnd) {
      setDateError('Selecione a data inicial e a data final.');
      return;
    }
    if (customStart > customEnd) {
      setDateError('A data inicial não pode ser posterior à data final.');
      return;
    }
    setDateError('');
    setAppliedStart(customStart);
    setAppliedEnd(customEnd);
    setPeriodMode('custom');
  }

  function handleShortcut(preset: 'last30' | 'last90') {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const toYMD = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const days = preset === 'last30' ? 30 : 90;
    const past = new Date(now.getTime() - days * 86400 * 1000);
    const start = toYMD(past);
    const end = toYMD(now);
    setDateError('');
    setCustomStart(start);
    setCustomEnd(end);
    setAppliedStart(start);
    setAppliedEnd(end);
    setPeriodMode('custom');
  }

  // Opções dinâmicas para selects de subdepartamento e agente
  const deptoOptions = useMemo(() => {
    const set = new Set<string>();
    for (const c of conversations) {
      const key = formatDeptoKey(c);
      if (key) set.add(key);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'pt-BR'));
  }, [conversations]);

  const agentOptions = useMemo(() => {
    const set = new Set<string>();
    for (const c of conversations) {
      if (c.assigneeName) set.add(c.assigneeName);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'pt-BR'));
  }, [conversations]);

  // Client-side filtering
  const filtered = conversations.filter((c) => {
    const esc = filterEscola.trim().toLowerCase();
    const ass = filterAssunto.trim().toLowerCase();
    if (esc && !c.unidade.toLowerCase().includes(esc)) return false;
    if (filterDepto && formatDeptoKey(c) !== filterDepto) return false;
    if (ass && !c.assunto.toLowerCase().includes(ass)) return false;
    if (filterStatus && c.status !== filterStatus) return false;
    if (filterOrigem && c.origem !== filterOrigem) return false;
    if (filterAgent === '__unassigned__' && c.assigneeName) return false;
    if (filterAgent && filterAgent !== '__unassigned__' && c.assigneeName !== filterAgent) return false;
    return true;
  });

  const hasFilter = Boolean(
    filterEscola.trim() ||
    filterDepto ||
    filterAssunto.trim() ||
    filterStatus ||
    filterOrigem ||
    filterAgent
  );

  function clearRowFilters() {
    setFilterEscola('');
    setFilterDepto('');
    setFilterAssunto('');
    setFilterStatus('');
    setFilterOrigem('');
    setFilterAgent('');
  }

  // Stats
  const total    = filtered.length;
  const resolved = filtered.filter((c) => c.status === 'resolved').length;
  const openCount = total - resolved;

  // CSAT do período conta pela data da AVALIAÇÃO, não pela data de abertura da
  // conversa. Com filtro nas linhas ativo, volta a ser a média das linhas visíveis.
  const rowsWithCsat = filtered.filter((c) => c.csatRating !== null);
  const csatIsMonthGlobal = !hasFilter && Boolean(csatMonth);
  const csat: CsatStat = !csatIsMonthGlobal
    ? {
        total: rowsWithCsat.length,
        avg: rowsWithCsat.length
          ? Math.round((rowsWithCsat.reduce((s, c) => s + (c.csatRating ?? 0), 0) / rowsWithCsat.length) * 10) / 10
          : null,
      }
    : csatMonth!;

  function buildFilterSummary(): string {
    const parts: string[] = [];
    if (filterDepto) parts.push(`Depto: ${filterDepto}`);
    if (filterStatus) parts.push(`Status: ${STATUS_MAP[filterStatus]?.label ?? filterStatus}`);
    if (filterOrigem) parts.push(`Origem: ${filterOrigem === 'ativo' ? 'Ativo' : 'Receptivo'}`);
    if (filterAgent === '__unassigned__') parts.push('Agente: Não atribuído');
    else if (filterAgent) parts.push(`Agente: ${filterAgent}`);
    if (filterEscola.trim()) parts.push(`Escola: ${filterEscola.trim()}`);
    if (filterAssunto.trim()) parts.push(`Assunto: ${filterAssunto.trim()}`);
    return parts.length > 0 ? parts.join(' · ') : 'Nenhum filtro adicional';
  }

  function handleExport(type: 'csv' | 'pdf') {
    if (loading || filtered.length === 0) return;

    const payload: BacklogExportPayload = {
      sectorName: sectorName || inboxName || 'WhatsApp',
      inboxName: inboxName ?? 'WhatsApp',
      periodLabel,
      filterSummary: buildFilterSummary(),
      generatedAt: new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }),
      summary: {
        total,
        resolved,
        open: openCount,
        csatAvg: csat.avg,
        csatCount: csat.total,
        csatIsMonthGlobal,
      },
      rows: filtered.map((c) => ({
        contactName: c.contactName,
        contactPhone: c.contactPhone,
        unidade: c.unidade,
        departamento: c.departamento,
        subdepartamento: c.subdepartamento,
        assunto: c.assunto,
        origem: c.origem === 'ativo' ? 'Ativo' : 'Receptivo',
        status: STATUS_MAP[c.status]?.label ?? c.status,
        assigneeName: c.assigneeName ?? '',
        createdAtLabel: formatDateExport(c.createdAt),
        csatRating: c.csatRating,
        csatFeedback: c.csatFeedback ?? '',
      })),
    };

    try {
      if (type === 'csv') exportBacklogCsv(payload);
      else exportBacklogPdf(payload);
      setExportFeedback({ kind: 'success', message: `Relatório ${type.toUpperCase()} exportado com sucesso!` });
    } catch (err) {
      console.error(err);
      setExportFeedback({ kind: 'error', message: `Erro ao gerar ${type.toUpperCase()}: ${(err as Error).message}` });
    } finally {
      setTimeout(() => setExportFeedback(null), 3500);
    }
  }

  const exportDisabled = loading || filtered.length === 0;

  return (
    <>
      {/* Backdrop */}
      <div className="fixed inset-0 z-40 bg-black/60 backdrop-blur-sm" onClick={onClose} />

      {/* Modal */}
      <div className="fixed inset-0 z-50 flex items-center justify-center p-4 pointer-events-none">
        <div
          className="pointer-events-auto w-full max-w-7xl max-h-[92vh] flex flex-col rounded-2xl shadow-2xl
            bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 overflow-hidden"
          onClick={(e) => e.stopPropagation()}
        >
          {/* Header + Exportação */}
          <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-4 border-b border-gray-100 dark:border-slate-800 shrink-0
            bg-gradient-to-br from-orange-50/50 via-white to-amber-50/30 dark:from-slate-900 dark:via-slate-900 dark:to-slate-900">
            <div className="flex items-center gap-3 min-w-0">
              <div className="p-2 rounded-xl bg-orange-600 text-white shadow-sm shadow-orange-600/30 shrink-0">
                <FileDown size={18} />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <h2 className="text-base font-bold text-gray-900 dark:text-slate-100 truncate">
                    Backlog — {sectorName ? `${sectorName} (${inboxName ?? 'WhatsApp'})` : (inboxName ?? 'WhatsApp')}
                  </h2>
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-orange-100 dark:bg-orange-950/40 text-orange-700 dark:text-orange-300">
                    <Sparkles size={11} /> CSV &amp; PDF
                  </span>
                </div>
                <p className="text-xs text-gray-500 dark:text-slate-400">
                  Filtre por período ou detalhes do atendimento e exporte o relatório.
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => handleExport('csv')}
                disabled={exportDisabled}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold
                  bg-emerald-600 hover:bg-emerald-500 active:scale-95 text-white shadow-sm transition-all
                  disabled:opacity-45 disabled:cursor-not-allowed disabled:active:scale-100"
                title="Exportar backlog filtrado em CSV (compatível com Excel)"
              >
                <FileSpreadsheet size={15} />
                <span>Exportar CSV</span>
              </button>

              <button
                type="button"
                onClick={() => handleExport('pdf')}
                disabled={exportDisabled}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold
                  bg-orange-600 hover:bg-orange-500 active:scale-95 text-white shadow-sm shadow-orange-600/30 transition-all
                  disabled:opacity-45 disabled:cursor-not-allowed disabled:active:scale-100"
                title="Exportar relatório executivo do backlog em PDF (A4 paisagem)"
              >
                <FileDown size={15} />
                <span>Exportar PDF</span>
              </button>

              <button
                type="button"
                onClick={onClose}
                className="p-1.5 rounded-lg text-gray-400 hover:text-gray-600 hover:bg-gray-100
                  dark:text-slate-500 dark:hover:text-slate-300 dark:hover:bg-slate-800 transition-colors ml-1"
                aria-label="Fechar modal"
              >
                <X size={18} />
              </button>
            </div>
          </div>

          {/* Seletor de Período (Meses rápidos + Datas Livres) */}
          <div className="px-6 py-3 border-b border-gray-100 dark:border-slate-800 shrink-0 bg-white dark:bg-slate-900 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-wide text-gray-600 dark:text-slate-300 flex items-center gap-1.5">
                <Calendar size={12} className="text-orange-600 dark:text-orange-400" />
                Período:
              </span>
              <span className="text-xs text-gray-500 dark:text-slate-400">
                Exibindo: <strong className="text-orange-600 dark:text-orange-400">{periodLabel}</strong>
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {availableMonths.map((m) => {
                const isSelected = periodMode === 'month' && selectedMonth === m;
                return (
                  <button
                    key={m}
                    type="button"
                    onClick={() => handleSelectMonth(m)}
                    disabled={loading}
                    className={clsx(
                      'px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-all whitespace-nowrap',
                      isSelected
                        ? 'bg-orange-600 text-white shadow-sm ring-2 ring-orange-600/30'
                        : 'bg-white dark:bg-slate-800 border border-gray-200 dark:border-slate-700 text-gray-700 dark:text-slate-300 hover:bg-gray-50 dark:hover:bg-slate-700'
                    )}
                  >
                    {formatMonth(m)}
                  </button>
                );
              })}

              <button
                type="button"
                onClick={() => setShowCustomDates((v) => !v)}
                className={clsx(
                  'px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-all whitespace-nowrap flex items-center gap-1.5',
                  periodMode === 'custom' || showCustomDates
                    ? 'bg-orange-600 text-white shadow-sm ring-2 ring-orange-600/30'
                    : 'bg-gray-100 dark:bg-slate-800 text-gray-700 dark:text-slate-300 hover:bg-gray-200 dark:hover:bg-slate-700'
                )}
              >
                <Calendar size={13} />
                <span>Datas Livres</span>
              </button>
            </div>

            {showCustomDates && (
              <div className="p-3 rounded-xl bg-orange-100/60 dark:bg-slate-800/90 border border-orange-200 dark:border-slate-700 flex flex-wrap items-center gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <label className="text-xs font-semibold text-gray-700 dark:text-slate-300">De:</label>
                  <input
                    type="date"
                    value={customStart}
                    onChange={(e) => setCustomStart(e.target.value)}
                    className="h-8 px-2.5 rounded-lg border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-700 text-xs font-semibold text-gray-800 dark:text-slate-100"
                  />
                  <label className="text-xs font-semibold text-gray-700 dark:text-slate-300">Até:</label>
                  <input
                    type="date"
                    value={customEnd}
                    onChange={(e) => setCustomEnd(e.target.value)}
                    className="h-8 px-2.5 rounded-lg border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-700 text-xs font-semibold text-gray-800 dark:text-slate-100"
                  />
                  <button
                    type="button"
                    onClick={handleApplyCustomDates}
                    disabled={loading}
                    className="h-8 px-3.5 rounded-lg bg-orange-600 hover:bg-orange-500 text-white text-xs font-semibold shadow-sm transition-colors disabled:opacity-50"
                  >
                    Filtrar Período
                  </button>
                </div>

                <div className="flex items-center gap-1.5 text-xs text-gray-500 dark:text-slate-400 ml-auto">
                  <span>Atalhos:</span>
                  <button
                    type="button"
                    onClick={() => handleShortcut('last30')}
                    disabled={loading}
                    className="px-2 py-1 rounded bg-white dark:bg-slate-700 hover:bg-orange-100 dark:hover:bg-slate-600 text-gray-700 dark:text-slate-300 text-xs font-medium border border-gray-200 dark:border-slate-600"
                  >
                    Últimos 30d
                  </button>
                  <button
                    type="button"
                    onClick={() => handleShortcut('last90')}
                    disabled={loading}
                    className="px-2 py-1 rounded bg-white dark:bg-slate-700 hover:bg-orange-100 dark:hover:bg-slate-600 text-gray-700 dark:text-slate-300 text-xs font-medium border border-gray-200 dark:border-slate-600"
                  >
                    Últimos 90d
                  </button>
                </div>

                {dateError && (
                  <p className="w-full text-xs font-medium text-red-600 dark:text-red-400">
                    {dateError}
                  </p>
                )}
              </div>
            )}

            {exportFeedback && (
              <div
                className={clsx(
                  'flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs font-semibold',
                  exportFeedback.kind === 'success'
                    ? 'bg-emerald-100 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-300'
                    : 'bg-red-100 dark:bg-red-950/40 text-red-700 dark:text-red-300'
                )}
              >
                {exportFeedback.kind === 'success' ? <Check size={13} /> : <X size={13} />}
                <span>{exportFeedback.message}</span>
              </div>
            )}
          </div>

          {/* Stats bar */}
          {!loading && !error && conversations.length > 0 && (
            <div className="flex items-center gap-6 px-6 py-2.5 border-b border-gray-100 dark:border-slate-800 shrink-0
              bg-gray-50 dark:bg-slate-950/40 text-sm flex-wrap">
              <span className="text-gray-500 dark:text-slate-400">
                <span className="font-semibold text-gray-800 dark:text-slate-100">{total}</span>
                {hasFilter && <span className="text-gray-400"> / {conversations.length}</span>}
                {' '}conversas
              </span>
              <span className="text-gray-500 dark:text-slate-400">
                <span className="font-semibold text-emerald-600 dark:text-emerald-400">{resolved}</span> resolvidas
              </span>
              <span className="text-gray-500 dark:text-slate-400">
                <span className="font-semibold text-blue-600 dark:text-blue-400">{openCount}</span> em aberto
              </span>
              {csat.avg !== null && (
                <span
                  className="flex items-center gap-1.5 text-gray-500 dark:text-slate-400"
                  title={hasFilter
                    ? 'Média das conversas listadas que receberam avaliação'
                    : 'Média de todas as avaliações respondidas no período'}
                >
                  CSAT médio:
                  <StarRating rating={csat.avg} />
                  <span className="text-xs text-gray-400">
                    ({csat.total} {csat.total === 1 ? 'avaliação' : 'avaliações'}
                    {csatIsMonthGlobal && ' no período'})
                  </span>
                </span>
              )}
            </div>
          )}

          {/* Filters */}
          {!loading && !error && conversations.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 px-6 py-2.5 border-b border-gray-100 dark:border-slate-800 shrink-0">
              <Filter size={13} className="text-orange-500 shrink-0" />

              {/* Select Departamento / Subdepartamento */}
              <select
                value={filterDepto}
                onChange={(e) => setFilterDepto(e.target.value)}
                className="text-xs font-medium px-2.5 py-1.5 rounded-lg border border-gray-200 dark:border-slate-700
                  bg-gray-50 dark:bg-slate-800 text-gray-700 dark:text-slate-200
                  focus:outline-none focus:ring-2 focus:ring-orange-500/30"
              >
                <option value="">Todos os subdepartamentos</option>
                {deptoOptions.map((dep) => (
                  <option key={dep} value={dep}>{dep}</option>
                ))}
              </select>

              {/* Select Status */}
              <select
                value={filterStatus}
                onChange={(e) => setFilterStatus(e.target.value)}
                className="text-xs font-medium px-2.5 py-1.5 rounded-lg border border-gray-200 dark:border-slate-700
                  bg-gray-50 dark:bg-slate-800 text-gray-700 dark:text-slate-200
                  focus:outline-none focus:ring-2 focus:ring-orange-500/30"
              >
                <option value="">Todos os status</option>
                <option value="resolved">Resolvido</option>
                <option value="open">Aberto</option>
                <option value="pending">Pendente</option>
                <option value="snoozed">Pausado</option>
              </select>

              {/* Select Origem */}
              <select
                value={filterOrigem}
                onChange={(e) => setFilterOrigem(e.target.value)}
                className="text-xs font-medium px-2.5 py-1.5 rounded-lg border border-gray-200 dark:border-slate-700
                  bg-gray-50 dark:bg-slate-800 text-gray-700 dark:text-slate-200
                  focus:outline-none focus:ring-2 focus:ring-orange-500/30"
              >
                <option value="">Todas as origens</option>
                <option value="receptivo">Receptivo</option>
                <option value="ativo">Ativo</option>
              </select>

              {/* Select Agente */}
              <select
                value={filterAgent}
                onChange={(e) => setFilterAgent(e.target.value)}
                className="text-xs font-medium px-2.5 py-1.5 rounded-lg border border-gray-200 dark:border-slate-700
                  bg-gray-50 dark:bg-slate-800 text-gray-700 dark:text-slate-200
                  focus:outline-none focus:ring-2 focus:ring-orange-500/30"
              >
                <option value="">Todos os agentes</option>
                <option value="__unassigned__">Não atribuído</option>
                {agentOptions.map((ag) => (
                  <option key={ag} value={ag}>{ag}</option>
                ))}
              </select>

              {/* Busca texto: Escola / Unidade */}
              <div className="relative flex-1 min-w-[150px]">
                <Search size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 dark:text-slate-500" />
                <input
                  type="text"
                  placeholder="Escola / Unidade"
                  value={filterEscola}
                  onChange={(e) => setFilterEscola(e.target.value)}
                  className="w-full text-xs pl-7 pr-2.5 py-1.5 rounded-lg border border-gray-200 dark:border-slate-700
                    bg-gray-50 dark:bg-slate-800 text-gray-700 dark:text-slate-300
                    placeholder-gray-400 dark:placeholder-slate-500 focus:outline-none focus:ring-2 focus:ring-orange-500/30"
                />
              </div>

              {/* Busca texto: Assunto */}
              <div className="relative flex-1 min-w-[140px]">
                <Search size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 dark:text-slate-500" />
                <input
                  type="text"
                  placeholder="Assunto"
                  value={filterAssunto}
                  onChange={(e) => setFilterAssunto(e.target.value)}
                  className="w-full text-xs pl-7 pr-2.5 py-1.5 rounded-lg border border-gray-200 dark:border-slate-700
                    bg-gray-50 dark:bg-slate-800 text-gray-700 dark:text-slate-300
                    placeholder-gray-400 dark:placeholder-slate-500 focus:outline-none focus:ring-2 focus:ring-orange-500/30"
                />
              </div>

              {hasFilter && (
                <button
                  type="button"
                  onClick={clearRowFilters}
                  className="text-xs px-2.5 py-1.5 rounded-lg text-orange-600 dark:text-orange-400 font-semibold
                    hover:bg-orange-50 dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
                >
                  Limpar filtros
                </button>
              )}
            </div>
          )}

          {/* Content */}
          <div className="flex-1 overflow-y-auto min-h-0">
            {loading ? (
              <div className="flex items-center justify-center gap-2 py-16 text-gray-400 dark:text-slate-500">
                <Loader2 size={18} className="animate-spin text-orange-500" />
                <span className="text-sm">Carregando conversas de {periodLabel}…</span>
              </div>
            ) : error ? (
              <div className="flex flex-col items-center justify-center py-16 gap-2 text-center px-6">
                <p className="text-sm text-red-500">{error}</p>
                <button
                  type="button"
                  onClick={fetchBacklog}
                  className="mt-2 px-4 py-2 rounded-lg text-sm bg-gray-100 dark:bg-slate-800 hover:bg-gray-200 dark:hover:bg-slate-700 transition-colors text-gray-600 dark:text-slate-300"
                >
                  Tentar novamente
                </button>
              </div>
            ) : conversations.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-16 gap-2 text-center">
                <MessageSquare size={32} className="text-gray-200 dark:text-slate-700" />
                <p className="text-sm text-gray-400 dark:text-slate-500">
                  Nenhuma conversa encontrada em {periodLabel}.
                </p>
              </div>
            ) : filtered.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-16 gap-2 text-center">
                <Search size={32} className="text-gray-200 dark:text-slate-700" />
                <p className="text-sm text-gray-400 dark:text-slate-500">Nenhuma conversa corresponde aos filtros.</p>
                <button
                  type="button"
                  onClick={clearRowFilters}
                  className="mt-1 text-xs px-3 py-1.5 rounded-lg bg-gray-100 dark:bg-slate-800 text-gray-500 dark:text-slate-400 hover:bg-gray-200 dark:hover:bg-slate-700 transition-colors"
                >
                  Limpar filtros
                </button>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="sticky top-0 z-10">
                    <tr className="border-b border-gray-100 dark:border-slate-800 bg-gray-50 dark:bg-slate-950/80 backdrop-blur-sm">
                      <th className="px-2.5 py-3 text-left text-xs font-semibold text-gray-500 dark:text-slate-400 uppercase tracking-wide w-8">#</th>
                      <th className="px-2.5 py-3 text-left text-xs font-semibold text-gray-500 dark:text-slate-400 uppercase tracking-wide">Contato</th>
                      <th className="px-2.5 py-3 text-left text-xs font-semibold text-gray-500 dark:text-slate-400 uppercase tracking-wide">Escola</th>
                      <th className="px-2.5 py-3 text-left text-xs font-semibold text-gray-500 dark:text-slate-400 uppercase tracking-wide">Departamento</th>
                      <th className="px-2.5 py-3 text-left text-xs font-semibold text-gray-500 dark:text-slate-400 uppercase tracking-wide">Assunto</th>
                      <th className="px-2.5 py-3 text-left text-xs font-semibold text-gray-500 dark:text-slate-400 uppercase tracking-wide">Origem</th>
                      <th className="px-2.5 py-3 text-left text-xs font-semibold text-gray-500 dark:text-slate-400 uppercase tracking-wide">Status</th>
                      <th className="px-2.5 py-3 text-left text-xs font-semibold text-gray-500 dark:text-slate-400 uppercase tracking-wide">Agente</th>
                      <th className="px-2.5 py-3 text-left text-xs font-semibold text-gray-500 dark:text-slate-400 uppercase tracking-wide">Data</th>
                      <th className="px-2.5 py-3 text-left text-xs font-semibold text-gray-500 dark:text-slate-400 uppercase tracking-wide">CSAT</th>
                      <th className="px-2.5 py-3 w-12"></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-50 dark:divide-slate-800/60">
                    {filtered.map((c, i) => {
                      const statusInfo = STATUS_MAP[c.status] ?? { label: c.status, cls: 'bg-gray-100 text-gray-500', icon: null };
                      return (
                        <tr
                          key={c.id}
                          onClick={() => setSelected(toModalConversation(c))}
                          className="hover:bg-gray-50 dark:hover:bg-slate-800/50 transition-colors cursor-pointer"
                        >
                          <td className="px-2.5 py-2.5 text-gray-400 dark:text-slate-600 tabular-nums">{i + 1}</td>

                          <td className="px-2.5 py-2.5 max-w-[190px]">
                            <p
                              className="font-medium text-gray-800 dark:text-slate-100 line-clamp-2 break-words"
                              title={c.contactName}
                            >
                              {c.contactName}
                            </p>
                            {c.contactPhone && (
                              <p className="text-xs text-gray-400 dark:text-slate-500 whitespace-nowrap">{c.contactPhone}</p>
                            )}
                          </td>

                          <td className="px-2.5 py-2.5 max-w-[135px]">
                            {c.unidade
                              ? <span className="text-xs text-gray-600 dark:text-slate-300 line-clamp-2">{c.unidade}</span>
                              : <span className="text-gray-300 dark:text-slate-700">—</span>
                            }
                          </td>

                          <td className="px-2.5 py-2.5 max-w-[135px]">
                            {c.departamento ? (
                              <div>
                                <p className="text-xs text-gray-600 dark:text-slate-300 truncate" title={c.departamento}>{c.departamento}</p>
                                {c.subdepartamento && (
                                  <p className="text-xs text-gray-400 dark:text-slate-500 truncate" title={c.subdepartamento}>{c.subdepartamento}</p>
                                )}
                              </div>
                            ) : (
                              <span className="text-gray-300 dark:text-slate-700">—</span>
                            )}
                          </td>

                          <td className="px-2.5 py-2.5 max-w-[155px]">
                            {c.assunto
                              ? <span className="text-xs text-gray-600 dark:text-slate-300 line-clamp-2" title={c.assunto}>{c.assunto}</span>
                              : <span className="text-gray-300 dark:text-slate-700">—</span>
                            }
                          </td>

                          <td className="px-2.5 py-2.5">
                            <ConversationOriginBadge origin={c.origem} />
                          </td>

                          <td className="px-2.5 py-2.5 whitespace-nowrap">
                            <span className={clsx('inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-xs font-medium', statusInfo.cls)}>
                              {statusInfo.icon}
                              {statusInfo.label}
                            </span>
                          </td>

                          <td className="px-2.5 py-2.5 max-w-[125px]">
                            {c.assigneeName
                              ? <span className="text-xs text-gray-600 dark:text-slate-300 block truncate" title={c.assigneeName}>{c.assigneeName}</span>
                              : (
                                <span className="inline-flex items-center gap-1 text-xs text-red-500 dark:text-red-400 whitespace-nowrap">
                                  <UserX size={12} /> Não atribuído
                                </span>
                              )
                            }
                          </td>

                          <td className="px-2.5 py-2.5 text-gray-500 dark:text-slate-400 tabular-nums whitespace-nowrap text-xs">
                            {formatDate(c.createdAt)}
                          </td>

                          <td className="px-2.5 py-2.5">
                            <StarRating rating={c.csatRating} />
                            {c.csatFeedback && (
                              <p className="text-xs text-gray-400 dark:text-slate-500 mt-0.5 max-w-[110px] truncate" title={c.csatFeedback}>
                                {c.csatFeedback}
                              </p>
                            )}
                          </td>

                          <td className="px-2.5 py-2.5">
                            <button
                              type="button"
                              onClick={(e) => { e.stopPropagation(); setSelected(toModalConversation(c)); }}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium
                                bg-blue-100 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300
                                hover:bg-blue-200 dark:hover:bg-blue-900/60 transition-colors"
                            >
                              <MessageSquare size={12} />
                              Abrir
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Conversation modal on top */}
      <ChatwootConversationModal
        conversation={selected}
        onClose={() => setSelected(null)}
      />
    </>
  );
}
