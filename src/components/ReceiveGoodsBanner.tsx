import React, { useMemo, useState, useEffect } from 'react';
import {
  BranchInfo,
  BranchTransfer,
  BranchTransferItem,
  StockCategoryId,
  getCategoryMeta,
} from '../types/stock';
import {
  BellRing,
  CheckCircle2,
  CheckSquare,
  PackageCheck,
  Square,
  Truck,
  ArrowRight,
  Barcode,
  Box,
  Loader2,
  Pencil,
  RotateCcw,
  AlertTriangle,
  X,
} from 'lucide-react';

interface ReceiveGoodsBannerProps {
  activeBranch: BranchInfo;
  transfers: BranchTransfer[];
  isReceiving?: boolean;
  isDiscarding?: boolean;
  onReceiveSelected: (selections: Array<{ transferId: string; itemIds: string[] }>) => void;
  onDiscardSelected?: (
    selections: Array<{ transferId: string; itemIds: string[] }>,
    reason?: string
  ) => Promise<void> | void;
  category?: StockCategoryId;
}

interface PendingRow {
  key: string;
  transfer: BranchTransfer;
  item: BranchTransferItem;
}

export const ReceiveGoodsBanner: React.FC<ReceiveGoodsBannerProps> = ({
  activeBranch,
  transfers,
  isReceiving = false,
  isDiscarding = false,
  onReceiveSelected,
  onDiscardSelected,
  category = 'battery',
}) => {
  const catMeta = getCategoryMeta(category);
  const entityCap = catMeta.label;
  const entityLower = catMeta.label.toLowerCase();
  const formatUnitWord = (qty: number, capitalize = false) => {
    const word = qty === 1 ? catMeta.label : catMeta.plural;
    return capitalize ? word : word.toLowerCase();
  };
  const pendingRows = useMemo<PendingRow[]>(() => {
    const rows: PendingRow[] = [];
    transfers
      .filter((t) => t.toBranchId === activeBranch.id && t.status !== 'received')
      .forEach((trf) => {
        (trf.items || []).forEach((item) => {
          if (!item.received) {
            rows.push({
              key: `${trf.id}::${item.id}`,
              transfer: trf,
              item,
            });
          }
        });
      });
    return rows;
  }, [transfers, activeBranch.id]);

  const [checkedKeys, setCheckedKeys] = useState<Set<string>>(new Set());
  const [pendingDiscardRows, setPendingDiscardRows] = useState<PendingRow[] | null>(null);
  const [discardReasonInput, setDiscardReasonInput] = useState<string>('');

  useEffect(() => {
    const valid = new Set(pendingRows.map((r) => r.key));
    setCheckedKeys((prev) => {
      const next = new Set<string>();
      prev.forEach((k) => {
        if (valid.has(k)) next.add(k);
      });
      return next;
    });
  }, [pendingRows]);

  const senderSummaries = useMemo(() => {
    const bySender = new Map<
      string,
      { senderName: string; isDiscardReturn: boolean; totalUnits: number; labels: string[] }
    >();
    pendingRows.forEach(({ transfer, item }) => {
      const isReturn = Boolean(transfer.isDiscardReturn);
      const mapKey = `${transfer.fromBranchId}::${isReturn ? 'return' : 'send'}`;
      const current = bySender.get(mapKey) || {
        senderName: transfer.fromBranchName,
        isDiscardReturn: isReturn,
        totalUnits: 0,
        labels: [],
      };
      current.totalUnits += item.quantity || 1;
      current.labels.push(`${item.quantity}× ${item.modelName}`);
      bySender.set(mapKey, current);
    });
    return Array.from(bySender.values());
  }, [pendingRows]);

  if (pendingRows.length === 0) return null;

  const isBusy = isReceiving || isDiscarding;
  const allChecked = pendingRows.length > 0 && checkedKeys.size === pendingRows.length;
  const totalPendingUnits = pendingRows.reduce((sum, r) => sum + (r.item.quantity || 0), 0);
  const checkedRows = pendingRows.filter((r) => checkedKeys.has(r.key));
  const checkedUnits = checkedRows.reduce((sum, r) => sum + (r.item.quantity || 0), 0);
  const discardableCheckedRows = checkedRows.filter((r) => !r.transfer.isDiscardReturn);
  const discardableCheckedUnits = discardableCheckedRows.reduce(
    (sum, r) => sum + (r.item.quantity || 0),
    0
  );
  const hasDiscardReturns = pendingRows.some((r) => Boolean(r.transfer.isDiscardReturn));

  const isFullBoxRow = (row: PendingRow) =>
    Boolean(row.transfer.isFullBoxTransfer || row.item.isFullBox);

  const toggleRow = (key: string) => {
    const clicked = pendingRows.find((r) => r.key === key);
    if (!clicked) return;
    if (isFullBoxRow(clicked)) {
      const siblingKeys = pendingRows
        .filter((r) => r.transfer.id === clicked.transfer.id)
        .map((r) => r.key);
      setCheckedKeys((prev) => {
        const next = new Set(prev);
        const alreadyAll = siblingKeys.every((k) => next.has(k));
        siblingKeys.forEach((k) => {
          if (alreadyAll) next.delete(k);
          else next.add(k);
        });
        return next;
      });
      return;
    }
    setCheckedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleAll = () => {
    if (allChecked) {
      setCheckedKeys(new Set());
    } else {
      setCheckedKeys(new Set(pendingRows.map((r) => r.key)));
    }
  };

  const buildSelections = (rows: PendingRow[]) => {
    const grouped = new Map<string, string[]>();
    rows.forEach((r) => {
      const list = grouped.get(r.transfer.id) || [];
      list.push(r.item.id);
      grouped.set(r.transfer.id, list);
    });
    return Array.from(grouped.entries()).map(([transferId, itemIds]) => ({
      transferId,
      itemIds,
    }));
  };

  const handleReceiveSingle = (row: PendingRow) => {
    if (isBusy) return;
    const rowsToUse = isFullBoxRow(row)
      ? pendingRows.filter((r) => r.transfer.id === row.transfer.id)
      : [row];
    onReceiveSelected(buildSelections(rowsToUse));
  };

  const handleReceiveChecked = () => {
    if (checkedRows.length === 0 || isBusy) return;
    onReceiveSelected(buildSelections(checkedRows));
  };

  const handleCheckAndReceiveAll = () => {
    if (pendingRows.length === 0 || isBusy) return;
    setCheckedKeys(new Set(pendingRows.map((r) => r.key)));
    onReceiveSelected(buildSelections(pendingRows));
  };

  const openDiscardConfirm = (rows: PendingRow[]) => {
    if (!onDiscardSelected || rows.length === 0 || isBusy) return;
    const expanded = new Map<string, PendingRow>();
    rows.forEach((r) => {
      if (isFullBoxRow(r)) {
        pendingRows
          .filter((pr) => pr.transfer.id === r.transfer.id)
          .forEach((pr) => expanded.set(pr.key, pr));
      } else {
        expanded.set(r.key, r);
      }
    });
    setDiscardReasonInput('');
    setPendingDiscardRows(Array.from(expanded.values()));
  };

  const handleConfirmDiscard = async () => {
    if (!onDiscardSelected || !pendingDiscardRows || pendingDiscardRows.length === 0 || isBusy) {
      return;
    }
    const selections = buildSelections(pendingDiscardRows);
    const reason = discardReasonInput.trim() || undefined;
    await onDiscardSelected(selections, reason);
    setPendingDiscardRows(null);
    setDiscardReasonInput('');
  };

  const headlineSummary = senderSummaries
    .map((s) =>
      s.isDiscardReturn
        ? `${s.senderName} discarded back what you sent: ${s.totalUnits} ${formatUnitWord(s.totalUnits)} (${s.labels.join(', ')}) — please receive that item back`
        : `${s.senderName} sent you ${s.totalUnits} ${formatUnitWord(s.totalUnits)} (${s.labels.join(', ')})`
    )
    .join(' · ');

  const confirmDiscardUnits = (pendingDiscardRows || []).reduce(
    (sum, r) => sum + (r.item.quantity || 0),
    0
  );
  const confirmReturnBranches = Array.from(
    new Set((pendingDiscardRows || []).map((r) => r.transfer.fromBranchName))
  );

  return (
    <div
      className={`rounded-xl shadow-md overflow-hidden border-2 ${
        hasDiscardReturns
          ? 'bg-rose-50/80 border-rose-400'
          : 'bg-amber-50/95 border-amber-400'
      }`}
    >
      {/* Notification Header */}
      <div
        className={`px-4 sm:px-5 py-3.5 text-slate-950 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
          hasDiscardReturns
            ? 'bg-gradient-to-r from-amber-500 via-orange-400 to-rose-400'
            : 'bg-gradient-to-r from-amber-500 via-amber-400 to-amber-500'
        }`}
      >
        <div className="flex items-start sm:items-center gap-3">
          <div className="w-9 h-9 rounded-lg bg-slate-950 text-amber-400 flex items-center justify-center shrink-0 shadow-xs">
            <BellRing className="w-5 h-5 animate-pulse" />
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="text-sm font-black tracking-tight">
                {headlineSummary}
              </h3>
              <span className="px-2 py-0.5 rounded-full text-[11px] font-extrabold bg-slate-950 text-amber-300">
                {pendingRows.length} Pending · {totalPendingUnits} Unit{totalPendingUnits === 1 ? '' : 's'}
              </span>
              {hasDiscardReturns && (
                <span className="px-2 py-0.5 rounded-full text-[11px] font-extrabold bg-rose-950 text-rose-200 inline-flex items-center gap-1">
                  <RotateCcw className="w-3 h-3" />
                  <span>Returned Back</span>
                </span>
              )}
            </div>
            <p className="text-xs font-semibold text-slate-900/90 mt-0.5">
              Click <strong>Receive</strong> to verify {entityLower} details and add to {activeBranch.shortName} stock, or <strong>Discard</strong> if sent by mistake to return it back.
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={handleCheckAndReceiveAll}
          disabled={isBusy}
          className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-extrabold text-white bg-emerald-700 hover:bg-emerald-800 disabled:opacity-60 rounded-lg shadow-sm transition-colors cursor-pointer shrink-0"
        >
          {isReceiving ? (
            <Loader2 className="w-4 h-4 animate-spin" />
          ) : (
            <PackageCheck className="w-4 h-4" />
          )}
          <span>Receive All & Review ({totalPendingUnits})</span>
        </button>
      </div>

      {/* Checklist Rows */}
      <div className="p-3 sm:p-4 space-y-2.5 bg-white/90">
        <div className="flex items-center justify-between px-2 py-1 text-xs border-b border-amber-200 pb-2">
          <button
            type="button"
            onClick={toggleAll}
            className="inline-flex items-center gap-2 font-bold text-slate-800 hover:text-blue-700 cursor-pointer"
          >
            {allChecked ? (
              <CheckSquare className="w-4 h-4 text-emerald-600" />
            ) : (
              <Square className="w-4 h-4 text-slate-500" />
            )}
            <span>{allChecked ? 'Uncheck All Items' : `Check All (${pendingRows.length} items)`}</span>
          </button>

          <span className="text-[11px] font-semibold text-slate-600">
            Selected: <strong className="text-slate-900">{checkedRows.length}</strong> item(s) ·{' '}
            <strong className="text-emerald-700">+{checkedUnits} units</strong>
          </span>
        </div>

        <div className="space-y-2">
          {pendingRows.map((row) => {
            const { key, transfer, item } = row;
            const isChecked = checkedKeys.has(key);
            const isReturn = Boolean(transfer.isDiscardReturn);
            return (
              <div
                key={key}
                className={`flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 p-3 rounded-xl border transition-all ${
                  isChecked
                    ? 'bg-emerald-50/90 border-emerald-400 ring-1 ring-emerald-400/50 shadow-2xs'
                    : isReturn
                    ? 'bg-rose-50/60 border-rose-300 hover:border-rose-400'
                    : 'bg-white border-amber-200 hover:border-amber-400'
                }`}
              >
                <div
                  onClick={() => toggleRow(key)}
                  className="flex items-start gap-3 flex-1 cursor-pointer select-none"
                >
                  <div className="pt-0.5 shrink-0">
                    {isChecked ? (
                      <CheckSquare className="w-5 h-5 text-emerald-600" />
                    ) : (
                      <Square className="w-5 h-5 text-slate-400" />
                    )}
                  </div>

                  <div className="space-y-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      {isReturn && (
                        <span className="inline-flex items-center gap-1 text-[10px] font-extrabold uppercase tracking-wide px-2 py-0.5 rounded bg-rose-600 text-white shadow-2xs">
                          <RotateCcw className="w-3 h-3" />
                          <span>Discarded Back to You</span>
                        </span>
                      )}
                      {isFullBoxRow(row) && (
                        <span className="inline-flex items-center gap-1 text-[10px] font-extrabold uppercase tracking-wide px-2 py-0.5 rounded bg-slate-900 text-amber-300 shadow-2xs">
                          <Box className="w-3 h-3" />
                          <span>
                            FULL BOX ({item.quantity || 30} CHARGERS)
                            {transfer.boxCode || item.boxCode ? ` · ${transfer.boxCode || item.boxCode}` : ''}
                          </span>
                        </span>
                      )}
                      <span className="text-xs font-extrabold text-slate-900 bg-slate-100 px-2 py-0.5 rounded border border-slate-200">
                        {item.modelName}
                      </span>
                      <span className="text-xs font-black text-emerald-700 bg-emerald-100 px-2 py-0.5 rounded border border-emerald-300">
                        +{item.quantity} {formatUnitWord(item.quantity, true)}
                      </span>
                      <span className="inline-flex items-center gap-1 text-[11px] font-bold text-blue-900 bg-blue-50 px-2 py-0.5 rounded border border-blue-200">
                        <Truck className="w-3 h-3 text-blue-600" />
                        <span>{transfer.fromBranchName}</span>
                        <ArrowRight className="w-3 h-3 text-blue-500" />
                        <span>{transfer.toBranchName}</span>
                      </span>
                    </div>

                    <div className="flex items-center gap-3 flex-wrap text-[11px] text-slate-600">
                      <span>
                        {isReturn ? 'Returned Date:' : 'Dispatched Date:'}{' '}
                        <strong className="font-mono text-slate-800">{transfer.date}</strong>
                      </span>
                      {transfer.partner && (
                        <span>
                          Carrier / Person: <strong className="text-slate-800">{transfer.partner}</strong>
                        </span>
                      )}
                      {isReturn && transfer.discardReason && (
                        <span className="font-semibold text-rose-700">
                          Reason: "{transfer.discardReason}"
                        </span>
                      )}
                      {(item.notes || transfer.notes) && (
                        <span className="italic text-slate-600">
                          "{item.notes || transfer.notes}"
                        </span>
                      )}
                    </div>

                    {( (item.serialDetails && item.serialDetails.length > 0) || (item.serialNos && item.serialNos.length > 0) ) && (
                      <div className="space-y-1 pt-0.5">
                        {(() => {
                          const detailMap = new Map(
                            (item.serialDetails || [])
                              .filter((d) => d?.serialNo)
                              .map((d) => [d.serialNo.trim().toUpperCase(), d])
                          );
                          const displayList = Array.from(
                            new Set([
                              ...(item.serialNos || []),
                              ...(item.serialDetails || []).map((d) => d.serialNo),
                            ].map((s) => s.trim().toUpperCase()).filter(Boolean))
                          );
                          const hasComponentDetails = displayList.some((sn) => {
                            const d = detailMap.get(sn);
                            return Boolean(d?.motorNo || d?.controllerNo || (d?.chassisNo && d.chassisNo !== sn));
                          });
                          if (!hasComponentDetails) {
                            return (
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <Barcode className="w-3.5 h-3.5 text-blue-600 shrink-0" />
                                {displayList.map((sn) => (
                                  <span
                                    key={sn}
                                    className="text-[10px] font-mono font-bold px-1.5 py-0.5 bg-blue-50 text-blue-800 border border-blue-200 rounded"
                                  >
                                    {sn}
                                  </span>
                                ))}
                              </div>
                            );
                          }
                          return (
                            <div className="flex flex-col gap-1">
                              {displayList.map((sn) => {
                                const d = detailMap.get(sn);
                                return (
                                  <div
                                    key={sn}
                                    className="inline-flex items-center gap-1.5 flex-wrap px-2 py-1 rounded-md bg-blue-50/80 border border-blue-200 text-[10px] font-mono"
                                  >
                                    <Barcode className="w-3 h-3 text-blue-600 shrink-0" />
                                    <span className="font-extrabold text-blue-900">
                                      SN: {sn}
                                    </span>
                                    {d?.batchNo && d.batchNo !== item.modelName && (
                                      <span className="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-900 border border-emerald-200 font-sans font-bold">
                                        {d.batchNo}
                                      </span>
                                    )}
                                    {d?.chassisNo && (
                                      <span className="px-1.5 py-0.5 rounded bg-white text-slate-800 border border-slate-200 font-semibold">
                                        CHS: {d.chassisNo}
                                      </span>
                                    )}
                                    {d?.motorNo && (
                                      <span className="px-1.5 py-0.5 rounded bg-cyan-50 text-cyan-900 border border-cyan-200 font-semibold">
                                        MOT: {d.motorNo}
                                      </span>
                                    )}
                                    {d?.controllerNo && (
                                      <span className="px-1.5 py-0.5 rounded bg-violet-50 text-violet-900 border border-violet-200 font-semibold">
                                        CTRL: {d.controllerNo}
                                      </span>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          );
                        })()}
                      </div>
                    )}
                  </div>
                </div>

                <div className="flex items-center justify-end gap-2 sm:shrink-0 pl-8 sm:pl-0">
                  <button
                    type="button"
                    onClick={() => handleReceiveSingle(row)}
                    disabled={isBusy}
                    className="inline-flex items-center gap-1.5 text-xs font-extrabold px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white shadow-xs transition-colors cursor-pointer"
                    title={
                      isReturn
                        ? 'Receive discarded item back into stock'
                        : 'Review / Edit details and receive into stock'
                    }
                  >
                    <Pencil className="w-3.5 h-3.5" />
                    <span>{isReturn ? `Receive Back ${entityCap}` : `Receive ${entityCap}`}</span>
                  </button>

                  {!isReturn && onDiscardSelected && (
                    <button
                      type="button"
                      onClick={() => openDiscardConfirm([row])}
                      disabled={isBusy}
                      className="inline-flex items-center gap-1.5 text-xs font-extrabold px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 disabled:opacity-60 text-white shadow-xs transition-colors cursor-pointer"
                      title={`Discard wrongly sent item and send back to ${transfer.fromBranchName}`}
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>Discard</span>
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {/* Bottom Action Bar */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-2 border-t border-amber-200">
          <span className="text-[11px] text-slate-600 font-medium">
            Clicking Receive opens the {entityLower} details to save into <strong>{activeBranch.name}</strong> stock. Clicking <strong>Discard</strong> returns wrongly sent stock back to the sender branch.
          </span>

          <div className="flex items-center gap-2 shrink-0 flex-wrap justify-end">
            {onDiscardSelected && (
              <button
                type="button"
                onClick={() => openDiscardConfirm(discardableCheckedRows)}
                disabled={discardableCheckedRows.length === 0 || isBusy}
                className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-extrabold text-white bg-rose-600 hover:bg-rose-700 disabled:bg-slate-200 disabled:text-slate-400 rounded-lg shadow-xs transition-colors cursor-pointer disabled:cursor-not-allowed"
              >
                {isDiscarding ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <RotateCcw className="w-3.5 h-3.5" />
                )}
                <span>
                  Discard Checked ({discardableCheckedRows.length} · {discardableCheckedUnits})
                </span>
              </button>
            )}

            <button
              type="button"
              onClick={handleReceiveChecked}
              disabled={checkedRows.length === 0 || isBusy}
              className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-extrabold text-white bg-blue-600 hover:bg-blue-700 disabled:bg-slate-300 disabled:text-slate-500 rounded-lg shadow-xs transition-colors cursor-pointer disabled:cursor-not-allowed"
            >
              {isReceiving ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <CheckCircle2 className="w-3.5 h-3.5" />
              )}
              <span>
                Receive Checked ({checkedRows.length} · +{checkedUnits} units)
              </span>
            </button>
          </div>
        </div>
      </div>

      {/* Discard & Send Back Confirmation Modal */}
      {pendingDiscardRows && pendingDiscardRows.length > 0 && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/75 backdrop-blur-xs">
          <div className="bg-white rounded-2xl shadow-2xl border-2 border-rose-300 w-full max-w-md overflow-hidden">
            <div className="px-5 py-3.5 bg-rose-600 text-white flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <AlertTriangle className="w-5 h-5 shrink-0" />
                <h4 className="text-sm font-extrabold">Discard & Send Back to Sender</h4>
              </div>
              <button
                type="button"
                onClick={() => !isDiscarding && setPendingDiscardRows(null)}
                className="p-1 rounded-lg text-rose-100 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4">
              <p className="text-xs text-slate-700 leading-relaxed">
                {(pendingDiscardRows || []).some((r) => isFullBoxRow(r)) ? (
                  <>
                    Rejecting a <strong>FULL BOX transfer</strong> atomically returns all{' '}
                    <strong className="text-slate-900">
                      {confirmDiscardUnits} {formatUnitWord(confirmDiscardUnits)}
                    </strong>{' '}
                    directly back into{' '}
                    <strong className="text-rose-700">{confirmReturnBranches.join(', ')}</strong>&apos;s
                    available box inventory (no partial rejection allowed).
                  </>
                ) : (
                  <>
                    This will discard{' '}
                    <strong className="text-slate-900">
                      {confirmDiscardUnits} {formatUnitWord(confirmDiscardUnits)}
                    </strong>{' '}
                    wrongly sent to <strong>{activeBranch.shortName}</strong> and send a return alert back to{' '}
                    <strong className="text-rose-700">{confirmReturnBranches.join(', ')}</strong> so they receive it back into their stock.
                  </>
                )}
              </p>

              <div className="max-h-36 overflow-y-auto space-y-1.5 bg-slate-50 border border-slate-200 rounded-xl p-2.5">
                {pendingDiscardRows.map(({ key, transfer, item }) => (
                  <div
                    key={key}
                    className="flex items-center justify-between gap-2 text-xs bg-white px-2.5 py-1.5 rounded-lg border border-slate-200"
                  >
                    <div className="min-w-0">
                      <div className="font-bold text-slate-900 truncate">
                        {item.quantity}× {item.modelName}
                      </div>
                      <div className="text-[10px] text-slate-500 truncate">
                        Back to {transfer.fromBranchName}
                        {item.serialNos && item.serialNos.length > 0
                          ? ` · ${item.serialNos.join(', ')}`
                          : ''}
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">
                  Reason for discarding (Optional):
                </label>
                <input
                  type="text"
                  value={discardReasonInput}
                  onChange={(e) => setDiscardReasonInput(e.target.value)}
                  placeholder="e.g. Wrongly sent, wrong model, quantity mismatch..."
                  maxLength={250}
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-rose-500"
                />
              </div>
            </div>

            <div className="px-5 py-3 bg-slate-100 border-t border-slate-200 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setPendingDiscardRows(null)}
                disabled={isDiscarding}
                className="px-4 py-2 text-xs font-semibold text-slate-700 bg-white hover:bg-slate-200 border border-slate-300 rounded-lg cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmDiscard}
                disabled={isDiscarding}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-extrabold text-white bg-rose-600 hover:bg-rose-700 disabled:opacity-60 rounded-lg shadow-xs cursor-pointer"
              >
                {isDiscarding ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <RotateCcw className="w-3.5 h-3.5" />
                )}
                <span>{isDiscarding ? 'Sending Back...' : 'Discard & Send Back'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

