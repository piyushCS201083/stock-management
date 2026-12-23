import React from 'react';
import {
  ArrowRight,
  Box,
  Clock,
  Truck,
  X,
} from 'lucide-react';
import {
  BRANCHES,
  ChargerBoxStatus,
  ChargerBoxSummary,
  ChargerBoxTransaction,
} from '../types/stock';

interface ChargerBoxDetailModalProps {
  box: ChargerBoxSummary | null;
  transactions: ChargerBoxTransaction[];
  onClose: () => void;
  onOutwardFullBox?: (box: ChargerBoxSummary) => void;
}

const getBranchShort = (id?: string) =>
  !id ? '—' : BRANCHES.find((b) => b.id === id)?.shortName || id;

export const getChargerBoxStatusBadge = (status: ChargerBoxStatus) => {
  switch (status) {
    case 'full':
      return {
        label: 'FULL',
        cls: 'bg-emerald-100 text-emerald-800 border-emerald-300',
      };
    case 'partial':
      return {
        label: 'PARTIAL',
        cls: 'bg-amber-100 text-amber-900 border-amber-300',
      };
    case 'in_transit':
      return {
        label: 'IN TRANSIT',
        cls: 'bg-blue-100 text-blue-800 border-blue-300',
      };
    case 'transferred':
      return {
        label: 'TRANSFERRED',
        cls: 'bg-indigo-100 text-indigo-800 border-indigo-300',
      };
    case 'empty':
      return {
        label: 'EMPTY',
        cls: 'bg-rose-100 text-rose-800 border-rose-300',
      };
    default:
      return {
        label: String(status).toUpperCase(),
        cls: 'bg-slate-100 text-slate-700 border-slate-300',
      };
  }
};

export const ChargerBoxDetailModal: React.FC<ChargerBoxDetailModalProps> = ({
  box,
  transactions,
  onClose,
  onOutwardFullBox,
}) => {
  if (!box) return null;

  const badge = getChargerBoxStatusBadge(box.status);
  const boxHistory = (transactions || [])
    .filter((t) => t.boxId === box.id || t.boxCode === box.boxCode)
    .sort((a, b) => Date.parse(b.createdAt || '') - Date.parse(a.createdAt || ''));

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-slate-950/75 backdrop-blur-xs overflow-y-auto">
      <div
        className="bg-white rounded-2xl shadow-2xl border-2 border-slate-300 w-full max-w-4xl flex flex-col overflow-hidden my-auto"
        style={{ maxHeight: 'min(92vh, calc(100% - 2rem))' }}
      >
        <div className="flex items-center justify-between px-5 sm:px-6 py-4 bg-slate-900 text-white shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-lg bg-amber-500/20 border border-amber-400/40 flex items-center justify-center text-amber-300">
              <Box className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-sm sm:text-base font-mono font-bold">{box.boxCode}</h2>
                <span className={`px-2 py-0.5 text-[10px] font-extrabold rounded border ${badge.cls}`}>
                  {badge.label}
                </span>
              </div>
              <p className="text-[11px] text-slate-300">
                {box.boxName || box.modelName} · {box.modelName} · {getBranchShort(box.branchId)}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-5">
          {/* Key stats */}
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
            <div className="p-2.5 rounded-lg bg-slate-100 border border-slate-200">
              <div className="text-[10px] font-bold uppercase text-slate-500">Capacity</div>
              <div className="text-lg font-black text-slate-900 tabular-nums">{box.totalCount}</div>
            </div>
            <div className="p-2.5 rounded-lg bg-emerald-50 border border-emerald-200">
              <div className="text-[10px] font-bold uppercase text-emerald-700">Available</div>
              <div className="text-lg font-black text-emerald-800 tabular-nums">{box.availableCount}</div>
            </div>
            <div className="p-2.5 rounded-lg bg-blue-50 border border-blue-200">
              <div className="text-[10px] font-bold uppercase text-blue-700">In Transit</div>
              <div className="text-lg font-black text-blue-800 tabular-nums">{box.inTransitCount}</div>
            </div>
            <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200">
              <div className="text-[10px] font-bold uppercase text-rose-700">Dispatched</div>
              <div className="text-lg font-black text-rose-800 tabular-nums">{box.dispatchedCount}</div>
            </div>
            <div className="p-2.5 rounded-lg bg-indigo-50 border border-indigo-200">
              <div className="text-[10px] font-bold uppercase text-indigo-700">Other Branch</div>
              <div className="text-lg font-black text-indigo-800 tabular-nums">{box.otherBranchCount}</div>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs p-3 bg-slate-50 border border-slate-200 rounded-xl">
            <div>
              <div className="text-[10px] font-bold text-slate-500 uppercase">Branch</div>
              <div className="font-bold text-slate-900">{getBranchShort(box.branchId)}</div>
            </div>
            <div>
              <div className="text-[10px] font-bold text-slate-500 uppercase">Inward Date</div>
              <div className="font-mono font-semibold text-slate-900">{box.inwardDate || '—'}</div>
            </div>
            <div>
              <div className="text-[10px] font-bold text-slate-500 uppercase">Supplier / Ref</div>
              <div className="font-semibold text-slate-900 truncate">
                {[box.supplier, box.referenceNo].filter(Boolean).join(' · ') || '—'}
              </div>
            </div>
            <div>
              <div className="text-[10px] font-bold text-slate-500 uppercase">Last Transfer</div>
              <div className="font-mono font-semibold text-slate-900">
                {box.lastTransferDate || '—'}
                {box.destinationBranchId ? ` → ${getBranchShort(box.destinationBranchId)}` : ''}
              </div>
            </div>
          </div>

          {/* Serials Table */}
          <div>
            <h3 className="text-xs font-extrabold uppercase tracking-wide text-slate-700 mb-2">
              All {box.serialDetails.length} Individual Charger Serial Numbers
            </h3>
            <div className="border border-slate-200 rounded-xl overflow-x-auto max-h-72 overflow-y-auto">
              <table className="w-full text-xs">
                <thead className="bg-slate-100 border-b border-slate-200 sticky top-0 text-slate-600">
                  <tr>
                    <th className="px-3 py-2 text-left font-bold w-12">#</th>
                    <th className="px-3 py-2 text-left font-bold">Serial Number</th>
                    <th className="px-3 py-2 text-left font-bold">Status</th>
                    <th className="px-3 py-2 text-left font-bold">Branch</th>
                    <th className="px-3 py-2 text-left font-bold">Inward / Outward</th>
                    <th className="px-3 py-2 text-left font-bold">Party / Note</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {box.serialDetails.map((s, idx) => {
                    const statusCls =
                      s.status === 'in_stock'
                        ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                        : s.status === 'in_transit'
                        ? 'bg-blue-50 text-blue-800 border-blue-200'
                        : 'bg-rose-50 text-rose-800 border-rose-200';
                    const statusLabel =
                      s.status === 'in_stock'
                        ? 'Available'
                        : s.status === 'in_transit'
                        ? 'In Transit'
                        : s.status === 'dispatched'
                        ? 'Dispatched'
                        : s.status;
                    return (
                      <tr key={s.serialNo} className="hover:bg-slate-50">
                        <td className="px-3 py-1.5 font-mono text-slate-400">{idx + 1}</td>
                        <td className="px-3 py-1.5 font-mono font-bold text-slate-900">{s.serialNo}</td>
                        <td className="px-3 py-1.5">
                          <span className={`px-2 py-0.5 text-[10px] font-bold rounded border ${statusCls}`}>
                            {statusLabel}
                          </span>
                        </td>
                        <td className="px-3 py-1.5 font-semibold text-slate-700">
                          {getBranchShort(s.branchId)}
                        </td>
                        <td className="px-3 py-1.5 font-mono text-[11px] text-slate-600">
                          {s.inwardDate || '—'}
                          {s.outwardDate ? ` / ${s.outwardDate}` : ''}
                        </td>
                        <td className="px-3 py-1.5 text-slate-600 truncate max-w-[200px]">
                          {s.outwardPartner || s.currentHolderOrLocation || s.outwardCause || '—'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* Transaction Timeline */}
          <div>
            <h3 className="text-xs font-extrabold uppercase tracking-wide text-slate-700 mb-2 flex items-center gap-1.5">
              <Clock className="w-3.5 h-3.5 text-slate-500" />
              <span>Box Transaction History ({boxHistory.length})</span>
            </h3>
            {boxHistory.length === 0 ? (
              <div className="p-4 text-xs text-slate-500 bg-slate-50 border border-slate-200 rounded-xl text-center">
                No transactions logged yet.
              </div>
            ) : (
              <div className="space-y-2">
                {boxHistory.map((tx) => (
                  <div
                    key={tx.id}
                    className="p-3 bg-slate-50 border border-slate-200 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                  >
                    <div className="space-y-0.5">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="px-2 py-0.5 rounded text-[10px] font-extrabold uppercase bg-slate-900 text-amber-300">
                          {tx.transactionType.replace(/_/g, ' ')}
                        </span>
                        <span className="font-mono font-bold text-slate-800">{tx.date}</span>
                        <span className="font-semibold text-slate-600">Qty: {tx.quantity}</span>
                      </div>
                      <div className="text-[11px] text-slate-700 flex items-center gap-1.5 flex-wrap">
                        {tx.sourceBranchId && <span>{getBranchShort(tx.sourceBranchId)}</span>}
                        {tx.sourceBranchId && tx.destinationBranchId && (
                          <ArrowRight className="w-3 h-3 text-slate-400" />
                        )}
                        {tx.destinationBranchId && <span>{getBranchShort(tx.destinationBranchId)}</span>}
                        {tx.remarks && <span className="text-slate-500 italic">— {tx.remarks}</span>}
                      </div>
                    </div>
                    <div className="text-[10px] font-mono text-slate-500 shrink-0">
                      {tx.performedBy ? `By ${tx.performedBy}` : ''}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="px-5 sm:px-6 py-3.5 bg-slate-100 border-t border-slate-200 flex items-center justify-between gap-3 shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 text-xs font-semibold text-slate-700 bg-white hover:bg-slate-200 border border-slate-300 rounded-lg cursor-pointer"
          >
            Close
          </button>
          {box.status === 'full' && onOutwardFullBox && (
            <button
              type="button"
              onClick={() => onOutwardFullBox(box)}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-extrabold text-white bg-blue-600 hover:bg-blue-700 rounded-lg shadow-sm cursor-pointer"
            >
              <Truck className="w-4 h-4" />
              <span>Outward Full Box (30)</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
