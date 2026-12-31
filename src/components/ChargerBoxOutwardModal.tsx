import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  Box,
  CheckCircle2,
  Loader2,
  Send,
  Truck,
  X,
} from 'lucide-react';
import {
  BatterySerialItem,
  BRANCHES,
  BranchTransfer,
  CHARGER_BOX_CAPACITY,
  ChargerBox,
  ChargerBoxSummary,
  DayRecord,
} from '../types/stock';
import {
  fromISODateString,
  getIndianTodayDate,
  getIndianTodayISODate,
  isAfterTodayIST,
  toISODateString,
} from '../utils/date';
import { apiOutwardChargerBox } from '../services/api';

interface ChargerBoxOutwardModalProps {
  isOpen: boolean;
  onClose: () => void;
  activeBranchId: string;
  availableBoxes: ChargerBoxSummary[];
  initialBoxId?: string | null;
  defaultDate?: string;
  onOutwarded: (result: {
    box: ChargerBox;
    mode: 'transfer' | 'dispatch';
    createdTransfer?: BranchTransfer;
    transfers?: BranchTransfer[];
    updatedLedger?: DayRecord;
    serials?: BatterySerialItem[];
  }) => void;
}

export const ChargerBoxOutwardModal: React.FC<ChargerBoxOutwardModalProps> = ({
  isOpen,
  onClose,
  activeBranchId,
  availableBoxes,
  initialBoxId,
  defaultDate,
  onOutwarded,
}) => {
  const todayIST = getIndianTodayDate();
  const todayISO = getIndianTodayISODate();

  const fullBoxes = useMemo(
    () =>
      (availableBoxes || []).filter(
        (b) => b.status === 'full' && b.availableCount === CHARGER_BOX_CAPACITY
      ),
    [availableBoxes]
  );

  const [selectedBoxId, setSelectedBoxId] = useState('');
  const [mode, setMode] = useState<'transfer' | 'dispatch'>('transfer');
  const [destinationBranchId, setDestinationBranchId] = useState('');
  const [purpose, setPurpose] = useState('Dealer / Customer Sale');
  const [partner, setPartner] = useState('');
  const [referenceNo, setReferenceNo] = useState('');
  const [date, setDate] = useState(defaultDate || todayIST);
  const [remarks, setRemarks] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setErrorMsg(null);
    const chosen =
      (initialBoxId && fullBoxes.find((b) => b.id === initialBoxId || b.boxCode === initialBoxId)) ||
      fullBoxes[0];
    setSelectedBoxId(chosen?.id || '');
    const sourceBranch = chosen?.branchId || activeBranchId;
    const firstDest = BRANCHES.find((b) => b.id !== 'all' && b.id !== sourceBranch);
    setDestinationBranchId(firstDest?.id || '');
    setMode('transfer');
    setPurpose('Dealer / Customer Sale');
    setPartner('');
    setReferenceNo('');
    setDate(defaultDate && !isAfterTodayIST(defaultDate) ? defaultDate : todayIST);
    setRemarks('');
  }, [isOpen, initialBoxId, fullBoxes, activeBranchId, defaultDate, todayIST]);

  const selectedBox = fullBoxes.find((b) => b.id === selectedBoxId) || null;
  const destinationOptions = useMemo(
    () =>
      BRANCHES.filter(
        (b) => b.id !== 'all' && b.id !== (selectedBox?.branchId || activeBranchId)
      ),
    [selectedBox, activeBranchId]
  );

  useEffect(() => {
    if (
      mode === 'transfer' &&
      destinationOptions.length > 0 &&
      !destinationOptions.some((b) => b.id === destinationBranchId)
    ) {
      setDestinationBranchId(destinationOptions[0].id);
    }
  }, [mode, destinationOptions, destinationBranchId]);

  if (!isOpen) return null;

  const handleConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting || !selectedBox) return;
    setErrorMsg(null);

    if (mode === 'transfer' && !destinationBranchId) {
      setErrorMsg('Please select a destination branch.');
      return;
    }
    if (!partner.trim()) {
      setErrorMsg('Customer / Dealer Name is mandatory for outward operations.');
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await apiOutwardChargerBox(selectedBox.id, {
        sourceBranchId: selectedBox.branchId,
        mode,
        destinationBranchId: mode === 'transfer' ? destinationBranchId : undefined,
        purpose: mode === 'dispatch' ? purpose.trim() || 'Direct Outward' : undefined,
        partner: partner.trim(),
        referenceNo: referenceNo.trim() || undefined,
        date,
        remarks: remarks.trim() || undefined,
      });
      if (!res.success || !res.box) {
        setErrorMsg(res.error || 'Could not outward charger box.');
        return;
      }
      onOutwarded({
        box: res.box,
        mode,
        createdTransfer: res.createdTransfer,
        transfers: res.transfers,
        updatedLedger: res.updatedLedger,
        serials: res.serials,
      });
      onClose();
    } finally {
      setIsSubmitting(false);
    }
  };

  const sourceBranchName =
    BRANCHES.find((b) => b.id === selectedBox?.branchId)?.name || selectedBox?.branchId || '';
  const destBranchName =
    BRANCHES.find((b) => b.id === destinationBranchId)?.name || destinationBranchId;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-slate-950/75 backdrop-blur-xs overflow-y-auto">
      <form
        onSubmit={handleConfirm}
        className="bg-white rounded-2xl shadow-2xl border-2 border-slate-300 w-full max-w-2xl flex flex-col overflow-hidden my-auto"
        style={{ maxHeight: 'min(92vh, calc(100% - 2rem))' }}
      >
        <div className="flex items-center justify-between px-5 sm:px-6 py-4 bg-slate-900 text-white shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-lg bg-blue-500/20 border border-blue-400/40 flex items-center justify-center text-blue-300">
              <Truck className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-sm sm:text-base font-bold">
                Complete Box Outward ({CHARGER_BOX_CAPACITY} Chargers)
              </h2>
              <p className="text-[11px] text-slate-300">
                Moves or dispatches all {CHARGER_BOX_CAPACITY} serials in a single atomic transaction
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

        <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-4">
          {fullBoxes.length === 0 ? (
            <div className="p-6 text-center bg-amber-50 border border-amber-200 rounded-xl space-y-1">
              <Box className="w-8 h-8 text-amber-500 mx-auto" />
              <div className="text-sm font-bold text-amber-950">No full boxes available</div>
              <p className="text-xs text-amber-800">
                Only boxes with status FULL ({CHARGER_BOX_CAPACITY}/{CHARGER_BOX_CAPACITY} available) can be outwarded as a complete box.
              </p>
            </div>
          ) : (
            <>
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">
                  Select Full Charger Box *
                </label>
                <select
                  value={selectedBoxId}
                  onChange={(e) => setSelectedBoxId(e.target.value)}
                  className="w-full px-3 py-2 text-xs font-bold border border-slate-300 rounded-lg bg-white text-slate-900"
                >
                  {fullBoxes.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.boxCode} — {b.modelName} ({BRANCHES.find((br) => br.id === b.branchId)?.shortName || b.branchId}) · {b.availableCount}/{b.capacity} Available
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <button
                  type="button"
                  onClick={() => setMode('transfer')}
                  className={`p-3 rounded-xl border-2 text-left transition-all cursor-pointer ${
                    mode === 'transfer'
                      ? 'border-blue-600 bg-blue-50 text-blue-950'
                      : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300'
                  }`}
                >
                  <div className="flex items-center gap-2 text-xs font-extrabold">
                    <Truck className="w-4 h-4 text-blue-600" />
                    <span>Branch Transfer</span>
                  </div>
                  <div className="text-[11px] text-slate-600 mt-0.5">
                    Creates pending receipt for destination branch
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => setMode('dispatch')}
                  className={`p-3 rounded-xl border-2 text-left transition-all cursor-pointer ${
                    mode === 'dispatch'
                      ? 'border-rose-600 bg-rose-50 text-rose-950'
                      : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300'
                  }`}
                >
                  <div className="flex items-center gap-2 text-xs font-extrabold">
                    <Send className="w-4 h-4 text-rose-600" />
                    <span>Direct Outward / Sale</span>
                  </div>
                  <div className="text-[11px] text-slate-600 mt-0.5">
                    Dispatches all 30 chargers out of inventory
                  </div>
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {mode === 'transfer' ? (
                  <div>
                    <label className="block text-[11px] font-bold text-slate-700 mb-1">
                      Destination Branch *
                    </label>
                    <select
                      value={destinationBranchId}
                      onChange={(e) => setDestinationBranchId(e.target.value)}
                      className="w-full px-3 py-2 text-xs font-semibold border border-slate-300 rounded-lg bg-white text-slate-900"
                    >
                      {destinationOptions.map((b) => (
                        <option key={b.id} value={b.id}>
                          {b.name}
                        </option>
                      ))}
                    </select>
                  </div>
                ) : (
                  <div>
                    <label className="block text-[11px] font-bold text-slate-700 mb-1">
                      Outward Purpose *
                    </label>
                    <input
                      type="text"
                      value={purpose}
                      onChange={(e) => setPurpose(e.target.value)}
                      placeholder="Dealer Sale / Dispatch / Bulk Order"
                      className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white text-slate-900"
                    />
                  </div>
                )}

                <div>
                  <label className="block text-[11px] font-bold text-slate-700 mb-1">
                    Outward Date (IST) *
                  </label>
                  <input
                    type="date"
                    max={todayISO}
                    value={toISODateString(date)}
                    onChange={(e) => {
                      const formatted = fromISODateString(e.target.value);
                      if (formatted && !isAfterTodayIST(formatted)) setDate(formatted);
                    }}
                    className="w-full px-3 py-2 text-xs font-semibold border border-slate-300 rounded-lg bg-white text-slate-900"
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-bold text-slate-700 mb-1">
                    Customer / Dealer Name <span className="text-rose-600">*</span>
                  </label>
                  <input
                    type="text"
                    value={partner}
                    onChange={(e) => setPartner(e.target.value)}
                    placeholder="Customer, dealer, driver, or transporter name"
                    className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white text-slate-900"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-slate-700 mb-1">
                    Reference / Challan No.
                  </label>
                  <input
                    type="text"
                    value={referenceNo}
                    onChange={(e) => setReferenceNo(e.target.value)}
                    placeholder="CHAL-001"
                    className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white text-slate-900"
                  />
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">Remarks</label>
                <input
                  type="text"
                  value={remarks}
                  onChange={(e) => setRemarks(e.target.value)}
                  placeholder="Optional outward note"
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white text-slate-900"
                />
              </div>

              {selectedBox && (
                <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-xl space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-extrabold text-slate-900 flex items-center gap-1.5">
                      <Box className="w-4 h-4 text-amber-600" />
                      <span>Preview: All {selectedBox.serialNos.length} Serials in {selectedBox.boxCode}</span>
                    </span>
                    <span className="inline-flex items-center gap-1 text-[11px] font-bold text-blue-800 bg-blue-50 px-2 py-0.5 rounded border border-blue-200">
                      <span>{sourceBranchName}</span>
                      <ArrowRight className="w-3 h-3" />
                      <span>{mode === 'transfer' ? destBranchName : purpose || 'Outward'}</span>
                    </span>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5 max-h-48 overflow-y-auto pr-1">
                    {selectedBox.serialNos.map((sn, i) => (
                      <div
                        key={sn}
                        className="px-2 py-1 rounded bg-white border border-slate-200 text-[11px] font-mono font-semibold text-slate-800 flex items-center justify-between"
                      >
                        <span className="text-slate-400 mr-1">{i + 1}.</span>
                        <span className="truncate">{sn}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}

          {errorMsg && (
            <div className="p-3 rounded-xl bg-rose-50 border border-rose-300 text-xs font-semibold text-rose-900 flex items-start gap-2">
              <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
          )}
        </div>

        <div className="px-5 sm:px-6 py-3.5 bg-slate-100 border-t border-slate-200 flex items-center justify-between gap-3 shrink-0">
          <button
            type="button"
            onClick={onClose}
            disabled={isSubmitting}
            className="px-4 py-2 text-xs font-semibold text-slate-700 bg-white hover:bg-slate-200 border border-slate-300 rounded-lg cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={isSubmitting || !selectedBox}
            className={`inline-flex items-center gap-2 px-5 py-2 text-xs font-extrabold text-white rounded-lg shadow-sm cursor-pointer disabled:bg-slate-300 disabled:text-slate-500 ${
              mode === 'transfer' ? 'bg-blue-600 hover:bg-blue-700' : 'bg-rose-600 hover:bg-rose-700'
            }`}
          >
            {isSubmitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />}
            <span>
              {isSubmitting
                ? 'Processing...'
                : mode === 'transfer'
                ? `Confirm Full Box Transfer (${CHARGER_BOX_CAPACITY})`
                : `Confirm Full Box Outward (${CHARGER_BOX_CAPACITY})`}
            </span>
          </button>
        </div>
      </form>
    </div>
  );
};
