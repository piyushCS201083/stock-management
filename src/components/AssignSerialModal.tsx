import React, { useState, useEffect } from 'react';
import {
  BatterySerialItem,
  BatteryMovementEvent,
  BRANCHES,
  DEFAULT_BRANCH_ID,
  StockCategoryId,
  getCategoryMeta,
  getSpecialModelLabel,
  hasLeadAcidPool,
  getVehicleColoursForModel,
  requiresContainerLot,
  normalizeContainerLotNo,
} from '../types/stock';
import {
  X,
  Barcode,
  Plus,
  Trash2,
  Save,
  CheckCircle2,
  AlertCircle,
  Truck,
  Edit2,
  Clock,
  Sparkles,
  Camera,
} from 'lucide-react';
import { BarcodeScannerModal } from './BarcodeScannerModal';
import { apiCheckActiveSerialsAcrossBranches } from '../services/api';

interface AssignSerialModalProps {
  isOpen: boolean;
  onClose: () => void;
  modelId: string;
  modelName: string;
  currentStock: number;
  existingSerials: BatterySerialItem[];
  allSerials?: Record<string, BatterySerialItem>;
  activeDate: string;
  initialTab?: 'assign_missing' | 'manage_existing';
  onSaveSerials: (items: BatterySerialItem[]) => Promise<boolean> | boolean | void;
  onUpdateSerial: (
    item: BatterySerialItem,
    previousSerialNo?: string
  ) => Promise<boolean> | boolean | void;
  category?: StockCategoryId;
}

export const AssignSerialModal: React.FC<AssignSerialModalProps> = ({
  isOpen,
  onClose,
  modelId,
  modelName,
  currentStock,
  existingSerials,
  allSerials,
  activeDate,
  initialTab,
  onSaveSerials,
  onUpdateSerial,
  category = 'battery',
}) => {
  const catMeta = getCategoryMeta(category);
  const isVehicle = category === 'vehicle';
  const requiresLot = requiresContainerLot(category);
  const serialPrefix = catMeta.prefix;
  const entityCap = catMeta.label;
  const entityLower = catMeta.label.toLowerCase();
  const entityPluralCap = catMeta.plural;
  const modelColours = getVehicleColoursForModel(modelId, modelName);
  const defaultVehicleColour = modelColours[0] || modelName;
  // In-stock serials for this model (including repair / service / lead_acid pools for special models)
  const rawInStockSerials = existingSerials.filter((s) => {
    if (modelId === 'repair') {
      return s.status === 'in_repair' || (s.status === 'in_stock' && s.modelId === 'repair');
    }
    if (modelId === 'service') {
      return s.status === 'service_standby' || (s.status === 'in_stock' && s.modelId === 'service');
    }
    if (modelId === 'lead_acid' && hasLeadAcidPool(category)) {
      return s.status === 'lead_acid' || (s.status === 'in_stock' && s.modelId === 'lead_acid');
    }
    return s.status === 'in_stock';
  });
  const inStockSerials = currentStock > 0 ? rawInStockSerials.slice(0, currentStock) : [];
  const missingCount = Math.max(0, currentStock - inStockSerials.length);
  const [formError, setFormError] = useState<string | null>(null);
  const [bulkContainerLotNo, setBulkContainerLotNo] = useState<string>('');

  // New serials form inputs
  const [newSerials, setNewSerials] = useState<
    Array<{
      serialNo: string;
      batchNo: string;
      containerLotNo: string;
      chassisNo: string;
      motorNo: string;
      controllerNo: string;
      inwardPartner: string;
      inwardCause: string;
    }>
  >([]);

  // Editing existing serial
  const [editingSerial, setEditingSerial] = useState<BatterySerialItem | null>(null);
  const [editForm, setEditForm] = useState<{
    newSerialNo: string;
    batchNo: string;
    containerLotNo: string;
    chassisNo: string;
    motorNo: string;
    controllerNo: string;
    status: BatterySerialItem['status'];
    inwardDate: string;
    inwardPartner: string;
    inwardCause: string;
    outwardDate: string;
    outwardPartner: string;
    outwardCause: string;
  }>({
    newSerialNo: '',
    batchNo: '',
    containerLotNo: '',
    chassisNo: '',
    motorNo: '',
    controllerNo: '',
    status: 'in_stock',
    inwardDate: '',
    inwardPartner: '',
    inwardCause: '',
    outwardDate: '',
    outwardPartner: '',
    outwardCause: '',
  });

  const [activeTab, setActiveTab] = useState<'assign_missing' | 'manage_existing'>('assign_missing');
  const [isScannerOpen, setIsScannerOpen] = useState(false);

  const maxNewAssignable = Math.max(0, currentStock - inStockSerials.length);

  const handleScanComplete = (scannedSerial: string) => {
    const trimmed = scannedSerial.trim();
    if (!trimmed) return;
    setNewSerials((prev) => {
      // If already in list, do not duplicate
      if (prev.some((r) => r.serialNo.toLowerCase() === trimmed.toLowerCase())) {
        return prev;
      }
      // If first row is empty, fill it
      if (prev.length === 1 && !prev[0].serialNo.trim()) {
        if (maxNewAssignable <= 0) {
          setFormError(
            currentStock <= 0
              ? `Cannot assign serial numbers for ${modelName} because stock quantity is 0.`
              : `All ${currentStock} stock unit(s) already have active serial numbers assigned.`
          );
          return prev;
        }
        return [{ ...prev[0], serialNo: trimmed }];
      }
      if (prev.length >= maxNewAssignable) {
        setFormError(
          currentStock <= 0
            ? `Cannot assign serial numbers for ${modelName} because stock quantity is 0.`
            : `Cannot assign more than ${maxNewAssignable} additional serial(s) (stock quantity: ${currentStock}).`
        );
        return prev;
      }
      return [
        ...prev,
        {
          serialNo: trimmed,
          batchNo: isVehicle ? defaultVehicleColour : modelName,
          containerLotNo: normalizeContainerLotNo(bulkContainerLotNo),
          chassisNo: isVehicle ? trimmed : '',
          motorNo: '',
          controllerNo: '',
          inwardPartner: '',
          inwardCause: `Barcode scanned on ${activeDate}`,
        },
      ];
    });
  };

  // Initialize new serial input rows when modal opens or missingCount changes
  useEffect(() => {
    if (isOpen) {
      setBulkContainerLotNo('');
      if (missingCount > 0) {
        const initialRows = Array.from({ length: Math.min(missingCount, 10) }, () => ({
          serialNo: '',
          batchNo: isVehicle ? defaultVehicleColour : modelName,
          containerLotNo: '',
          chassisNo: '',
          motorNo: '',
          controllerNo: '',
          inwardPartner: '',
          inwardCause: 'Current stock inventory baseline',
        }));
        setNewSerials(initialRows);
        setActiveTab(initialTab || 'assign_missing');
      } else {
        setActiveTab(initialTab || 'manage_existing');
        setNewSerials([]);
      }
      setEditingSerial(null);
      setFormError(null);
    }
  }, [isOpen, missingCount, modelId, modelName, initialTab, serialPrefix, isVehicle, defaultVehicleColour]);

  const handleAddRow = () => {
    setFormError(null);
    if (currentStock <= 0) {
      setFormError(
        `Cannot assign serial numbers for ${modelName} because current stock quantity is 0.`
      );
      return;
    }
    if (newSerials.length >= maxNewAssignable) {
      setFormError(
        `Cannot exceed available stock quantity (${currentStock}). Currently ${inStockSerials.length} active serial(s) exist.`
      );
      return;
    }
    setNewSerials((prev) => [
      ...prev,
      {
        serialNo: '',
        batchNo: isVehicle ? defaultVehicleColour : modelName,
        containerLotNo: normalizeContainerLotNo(bulkContainerLotNo),
        chassisNo: '',
        motorNo: '',
        controllerNo: '',
        inwardPartner: '',
        inwardCause: '',
      },
    ]);
  };

  const handleRemoveRow = (index: number) => {
    setFormError(null);
    setNewSerials((prev) => prev.filter((_, i) => i !== index));
  };

  const handleRowChange = (index: number, field: string, value: string) => {
    setFormError(null);
    setNewSerials((prev) => {
      const copy = [...prev];
      copy[index] = { ...copy[index], [field]: value };
      return copy;
    });
  };

  const isDuplicateSerialInInventory = (
    cleanSerial: string,
    ignoreSerial?: string,
    allowDispatched = false
  ): BatterySerialItem | null => {
    const cleanIgnore = ignoreSerial ? ignoreSerial.trim().toUpperCase() : '';
    if (cleanSerial === cleanIgnore) return null;
    if (allSerials) {
      const direct = allSerials[cleanSerial];
      if (direct && (!allowDispatched || direct.status !== 'dispatched')) return direct;
      const foundKey = Object.keys(allSerials).find(
        (k) => k.trim().toUpperCase() === cleanSerial
      );
      if (foundKey && allSerials[foundKey]) {
        const match = allSerials[foundKey];
        if (!allowDispatched || match.status !== 'dispatched') return match;
      }
    }
    const inList = existingSerials.find((s) => s.serialNo.trim().toUpperCase() === cleanSerial);
    if (inList && (!allowDispatched || inList.status !== 'dispatched')) return inList;
    return null;
  };

  const handleSaveNewSerials = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const validRows = newSerials.filter((r) => r.serialNo.trim().length > 0);
    if (validRows.length === 0) {
      setFormError('Strict rule: Please enter at least one real serial number.');
      return;
    }

    if (currentStock <= 0) {
      setFormError(
        `Cannot assign serial numbers for ${modelName} because current stock quantity is 0.`
      );
      return;
    }
    if (inStockSerials.length + validRows.length > currentStock) {
      setFormError(
        `Cannot have ${inStockSerials.length + validRows.length} active serial(s) for ${modelName} when stock quantity is ${currentStock}.`
      );
      return;
    }

    const seenInBatch = new Set<string>();
    const tokensToCheck: string[] = [];
    for (const r of validRows) {
      const cleanSn = r.serialNo.trim().toUpperCase();
      if (/-(?:OUT|REP|SVC|RCV)-[A-Z0-9]+$/i.test(cleanSn)) {
        setFormError(
          `Strict rule: "${cleanSn}" is an auto-generated placeholder serial. Enter the real physical serial number.`
        );
        return;
      }
      if (seenInBatch.has(cleanSn)) {
        setFormError(`Duplicate serial number "${cleanSn}" entered twice in this form.`);
        return;
      }
      seenInBatch.add(cleanSn);
      tokensToCheck.push(cleanSn);
      const localActive = isDuplicateSerialInInventory(cleanSn, undefined, true);
      if (localActive) {
        const bName =
          BRANCHES.find((b) => b.id === (localActive.branchId || DEFAULT_BRANCH_ID))?.name ||
          localActive.branchId ||
          'stock';
        setFormError(
          `Serial No. "${cleanSn}" is currently in stock at ${bName} and cannot be inwarded again until dispatched.`
        );
        return;
      }
      if (isVehicle && (!r.batchNo.trim() || r.batchNo.trim() === '__custom__')) {
        setFormError(`Please choose or enter a colour for serial "${cleanSn}".`);
        return;
      }
      const cleanLot = normalizeContainerLotNo(r.containerLotNo);
      if (requiresLot && !cleanLot) {
        setFormError(`Please enter Container No. / Lot No. for serial "${cleanSn}".`);
        return;
      }
    }

    const remoteActive = await apiCheckActiveSerialsAcrossBranches(category, tokensToCheck);
    const firstRemoteToken = tokensToCheck.find(
      (t) => remoteActive[t] && remoteActive[t].status !== 'dispatched'
    );
    if (firstRemoteToken) {
      const item = remoteActive[firstRemoteToken];
      const bName =
        BRANCHES.find((b) => b.id === (item.branchId || DEFAULT_BRANCH_ID))?.name ||
        item.branchId ||
        'another branch';
      setFormError(
        `Serial No. "${firstRemoteToken}" is currently in stock at ${bName} and cannot be inwarded again until dispatched.`
      );
      return;
    }

    const nowIso = new Date().toISOString();
    const targetEventType: BatteryMovementEvent['type'] =
      modelId === 'repair'
        ? 'repair_in'
        : modelId === 'service'
        ? 'service'
        : modelId === 'lead_acid' && hasLeadAcidPool(category)
        ? 'lead_acid'
        : 'in';
    const targetStatus: BatterySerialItem['status'] =
      modelId === 'repair'
        ? 'in_repair'
        : modelId === 'service'
        ? 'service_standby'
        : modelId === 'lead_acid' && hasLeadAcidPool(category)
        ? 'lead_acid'
        : 'in_stock';

    const itemsToSave: BatterySerialItem[] = validRows.map((r, i) => {
      const event: BatteryMovementEvent = {
        id: `evt_assign_${Date.now()}_${i}`,
        timestamp: nowIso,
        date: activeDate,
        type: targetEventType,
        cause: r.inwardCause.trim() || `Assigned to stock on ${activeDate}`,
        partner: r.inwardPartner.trim() || undefined,
      };

      const cleanSn = r.serialNo.trim().toUpperCase();
      const cleanLot = normalizeContainerLotNo(r.containerLotNo);
      const cleanChassis = r.chassisNo.trim().toUpperCase() || (isVehicle ? cleanSn : '');
      const cleanMotor = r.motorNo.trim().toUpperCase();
      const cleanController = r.controllerNo.trim().toUpperCase();
      return {
        serialNo: cleanSn,
        batchNo: r.batchNo.trim() || (isVehicle ? defaultVehicleColour : modelName),
        ...(cleanLot ? { containerLotNo: cleanLot } : {}),
        ...(cleanChassis ? { chassisNo: cleanChassis } : {}),
        ...(cleanMotor ? { motorNo: cleanMotor } : {}),
        ...(cleanController ? { controllerNo: cleanController } : {}),
        modelId,
        modelName,
        status: targetStatus,
        inwardDate: activeDate,
        inwardPartner: r.inwardPartner.trim() || undefined,
        inwardCause: r.inwardCause.trim() || `Assigned to stock on ${activeDate}`,
        history: [event],
      };
    });

    const ok = await onSaveSerials(itemsToSave);
    if (ok === false) {
      setFormError(
        `Could not save serial(s) for ${modelName}: stock quantity (${currentStock}) capacity exceeded.`
      );
      return;
    }
    onClose();
  };

  const startEdit = (item: BatterySerialItem) => {
    setFormError(null);
    setEditingSerial(item);
    setEditForm({
      newSerialNo: item.serialNo,
      batchNo: item.batchNo || (isVehicle ? defaultVehicleColour : modelName),
      containerLotNo: item.containerLotNo || '',
      chassisNo: item.chassisNo || '',
      motorNo: item.motorNo || '',
      controllerNo: item.controllerNo || '',
      status: item.status,
      inwardDate: item.inwardDate,
      inwardPartner: item.inwardPartner || '',
      inwardCause: item.inwardCause || '',
      outwardDate: item.outwardDate || (item.status === 'dispatched' ? activeDate : ''),
      outwardPartner: item.outwardPartner || '',
      outwardCause: item.outwardCause || '',
    });
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingSerial) return;
    setFormError(null);

    const finalSerialNo = editForm.newSerialNo.trim().toUpperCase() || editingSerial.serialNo;
    if (isDuplicateSerialInInventory(finalSerialNo, editingSerial.serialNo)) {
      setFormError(
        `Serial No. "${finalSerialNo}" already exists! Cannot rename to an already registered serial number.`
      );
      return;
    }
    if (isVehicle && editForm.batchNo.trim() === '__custom__') {
      setFormError('Please enter a valid custom colour.');
      return;
    }
    if (editForm.status !== 'dispatched') {
      const wasActive = editingSerial.status !== 'dispatched';
      const projectedActiveCount = existingSerials.filter(
        (s) => s.status !== 'dispatched' && s.serialNo !== editingSerial.serialNo
      ).length + 1;
      const effectiveMax = Math.max(0, currentStock);
      if (effectiveMax <= 0 || (!wasActive && projectedActiveCount > effectiveMax) || projectedActiveCount > effectiveMax) {
        setFormError(
          effectiveMax <= 0
            ? `Cannot keep active serial "${finalSerialNo}" for ${modelName} because stock quantity is 0.`
            : `Cannot have ${projectedActiveCount} active serial(s) for ${modelName} when stock quantity is ${effectiveMax}.`
        );
        return;
      }
    }

    const nowIso = new Date().toISOString();
    const updatedHistory = [...(editingSerial.history || [])];

    // Log update event
    updatedHistory.push({
      id: `evt_upd_${Date.now()}`,
      timestamp: nowIso,
      date: activeDate,
      type:
        editForm.status === 'dispatched'
          ? 'out'
          : editForm.status === 'in_repair'
          ? 'repair_in'
          : editForm.status === 'service_standby'
          ? 'service'
          : editForm.status === 'lead_acid'
          ? 'lead_acid'
          : 'in',
      cause:
        editForm.status === 'dispatched'
          ? editForm.outwardCause || 'Dispatched / updated in app'
          : 'Serial or movement details updated',
      partner: editForm.status === 'dispatched' ? editForm.outwardPartner : editForm.inwardPartner,
    });

    const previousSerialNo =
      finalSerialNo !== editingSerial.serialNo ? editingSerial.serialNo : undefined;

    const updatedItem: BatterySerialItem = {
      ...editingSerial,
      serialNo: finalSerialNo,
      batchNo: editForm.batchNo.trim() || editingSerial.batchNo,
      containerLotNo: normalizeContainerLotNo(editForm.containerLotNo) || undefined,
      chassisNo: editForm.chassisNo.trim().toUpperCase() || undefined,
      motorNo: editForm.motorNo.trim().toUpperCase() || undefined,
      controllerNo: editForm.controllerNo.trim().toUpperCase() || undefined,
      status: editForm.status,
      inwardDate: editForm.inwardDate || editingSerial.inwardDate,
      inwardPartner: editForm.inwardPartner.trim() || undefined,
      inwardCause: editForm.inwardCause.trim() || undefined,
      outwardDate: editForm.status === 'dispatched' ? (editForm.outwardDate || activeDate) : undefined,
      outwardPartner: editForm.status === 'dispatched' ? (editForm.outwardPartner.trim() || undefined) : undefined,
      outwardCause: editForm.status === 'dispatched' ? (editForm.outwardCause.trim() || undefined) : undefined,
      history: updatedHistory,
    };

    const ok = await onUpdateSerial(updatedItem, previousSerialNo);
    if (ok === false) {
      setFormError(
        `Could not update serial "${finalSerialNo}": stock quantity (${currentStock}) capacity exceeded.`
      );
      return;
    }
    setEditingSerial(null);
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-slate-950/70 backdrop-blur-xs overflow-y-auto">
      <div
        className="bg-white rounded-2xl shadow-2xl border-2 border-slate-300 w-full max-w-3xl flex flex-col overflow-y-auto overscroll-contain my-auto ring-1 ring-slate-900/10 animate-in fade-in zoom-in-95"
        style={{ maxHeight: 'min(90vh, calc(100% - 2rem))' }}
      >
        {/* Modal Header */}
        <div className="sticky top-0 z-20 flex items-center justify-between px-6 py-4 bg-slate-900 text-white shrink-0 rounded-t-2xl shadow-sm">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-lg bg-amber-500/20 border border-amber-500/40 flex items-center justify-center text-amber-400">
              <Barcode className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-base font-bold">Assign & Update Serial Numbers</h2>
                <span className="text-[11px] px-2 py-0.5 rounded bg-amber-400 text-slate-950 font-bold uppercase tracking-wider">
                  {modelName}
                </span>
              </div>
              <p className="text-xs text-slate-400">
                {isVehicle ? 'Model' : 'Batch'}: <strong className="text-white">{modelName}</strong> · Today's Stock:{' '}
                <strong className="text-white">{currentStock} units</strong>
              </p>
            </div>
          </div>

          <button
            onClick={onClose}
            className="p-1 rounded-lg text-slate-400 hover:text-white transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Stock Status Bar */}
        <div className="px-6 py-3 bg-slate-50 border-b border-slate-200 flex items-center justify-between flex-wrap gap-2 text-xs">
          <div className="flex items-center gap-4">
            <div>
              <span className="text-slate-500">Total Stock in Sheet:</span>{' '}
              <strong className="text-slate-900 font-bold text-sm tabular-nums">{currentStock}</strong>
            </div>
            <div>
              <span className="text-slate-500">Assigned Serials:</span>{' '}
              <strong className="text-emerald-700 font-bold text-sm tabular-nums">
                {inStockSerials.length}
              </strong>
            </div>
            <div>
              <span className="text-slate-500">Unassigned Units:</span>{' '}
              <strong
                className={`text-sm font-bold tabular-nums ${
                  missingCount > 0 ? 'text-amber-600' : 'text-slate-500'
                }`}
              >
                {missingCount}
              </strong>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              onClick={() => {
                setActiveTab('assign_missing');
                setEditingSerial(null);
              }}
              className={`px-3 py-1 text-xs font-semibold rounded-md transition-colors cursor-pointer ${
                activeTab === 'assign_missing'
                  ? 'bg-amber-500 text-slate-950 font-bold'
                  : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-100'
              }`}
            >
              + Assign Serial Numbers ({missingCount})
            </button>
            <button
              onClick={() => {
                setActiveTab('manage_existing');
                setEditingSerial(null);
              }}
              className={`px-3 py-1 text-xs font-semibold rounded-md transition-colors cursor-pointer ${
                activeTab === 'manage_existing'
                  ? 'bg-slate-900 text-white font-bold'
                  : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-100'
              }`}
            >
              View & Edit Serials ({existingSerials.length})
            </button>
          </div>
        </div>

        {/* Modal Body */}
        <div className="flex-1 p-6 space-y-4">
          {formError && (
            <div className="p-3 bg-rose-50 border border-rose-300 rounded-lg text-xs text-rose-800 font-semibold flex items-start gap-2">
              <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <span>{formError}</span>
            </div>
          )}

          {/* Always show currently in-stock serial numbers right at top when available */}
          {inStockSerials.length > 0 && !editingSerial && (
            <div className="p-3 bg-emerald-50/70 border border-emerald-200 rounded-lg space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-bold text-emerald-900 flex items-center gap-1.5">
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                  Currently In-Stock Serial Numbers ({inStockSerials.length})
                </span>
                <span className="text-[11px] text-emerald-700">Click any serial to view/edit</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {inStockSerials.map((s) => {
                  const hasComponents = Boolean(s.chassisNo || s.motorNo || s.controllerNo);
                  const chipTitle = [
                    s.chassisNo ? `Chassis: ${s.chassisNo}` : '',
                    s.motorNo ? `Motor: ${s.motorNo}` : '',
                    s.controllerNo ? `Controller: ${s.controllerNo}` : '',
                  ]
                    .filter(Boolean)
                    .join(' · ');
                  return (
                    <button
                      key={s.serialNo}
                      type="button"
                      onClick={() => startEdit(s)}
                      title={chipTitle || 'Click to view/edit'}
                      className="px-2 py-1 rounded bg-white hover:bg-emerald-100 border border-emerald-300 font-mono text-left cursor-pointer shadow-2xs"
                    >
                      <span className="font-bold text-[11px] text-emerald-900 block">
                        {s.serialNo}
                      </span>
                      {s.containerLotNo && (
                        <span className="block text-[9px] font-bold text-indigo-700">
                          Lot: {s.containerLotNo}
                        </span>
                      )}
                      {hasComponents && (
                        <span className="block text-[9px] font-medium text-slate-600">
                          {[
                            s.chassisNo &&
                            s.chassisNo.trim().toUpperCase() !== s.serialNo.trim().toUpperCase()
                              ? `CHS:${s.chassisNo}`
                              : '',
                            s.motorNo ? `MOT:${s.motorNo}` : '',
                            s.controllerNo ? `CTRL:${s.controllerNo}` : '',
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* TAB 1: Assign Missing Serials */}
          {activeTab === 'assign_missing' && !editingSerial && (
            <form onSubmit={handleSaveNewSerials} className="space-y-4">
              <div className="p-3 bg-amber-50/70 border border-amber-200 rounded-lg flex items-start gap-2.5 text-xs text-amber-900">
                <AlertCircle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                <div>
                  <span className="font-bold block">
                    {missingCount > 0
                      ? `${missingCount} units of ${modelName} currently do not have serial numbers assigned.`
                      : `All current ${currentStock} stock units have serial numbers assigned!`}
                  </span>
                  <p className="text-[11px] text-amber-800 mt-0.5">
                    Enter the unique serial number for each {entityLower}. You can also edit the suggested serials or add more rows below.
                  </p>
                </div>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between text-xs font-bold text-slate-700">
                  <span>{entityCap} Serial Number Rows</span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setIsScannerOpen(true)}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-bold text-white bg-blue-600 hover:bg-blue-700 rounded-md transition-all cursor-pointer shadow-2xs"
                      title={`Scan ${entityLower} barcodes or QR codes with camera`}
                    >
                      <Camera className="w-3.5 h-3.5" />
                      <span>Scan Barcode</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleAddRow}
                      disabled={currentStock <= 0 || newSerials.length >= maxNewAssignable}
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-xs text-blue-700 hover:text-blue-900 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-md font-semibold cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>Add Row</span>
                    </button>
                  </div>
                </div>

                {requiresLot && newSerials.length > 0 && (
                  <div className="p-2.5 rounded-lg bg-indigo-50/70 border border-indigo-200 flex flex-col sm:flex-row sm:items-center gap-2">
                    <div className="flex-1">
                      <label className="text-[10px] font-bold text-indigo-950 uppercase block mb-0.5">
                        Container No. / Lot No. (Apply to All Rows) *
                      </label>
                      <input
                        type="text"
                        value={bulkContainerLotNo}
                        onChange={(e) => setBulkContainerLotNo(e.target.value.toUpperCase())}
                        placeholder="e.g. CONT-01 or LOT-NOV26-A"
                        className="w-full px-2.5 py-1.5 text-xs font-mono font-bold text-slate-900 bg-white border border-indigo-300 rounded focus:border-indigo-500 focus:outline-none uppercase"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        const cleanLot = normalizeContainerLotNo(bulkContainerLotNo);
                        if (!cleanLot) return;
                        setFormError(null);
                        setNewSerials((prev) => prev.map((r) => ({ ...r, containerLotNo: cleanLot })));
                      }}
                      className="px-3 py-1.5 sm:mt-4 text-xs font-bold text-white bg-indigo-600 hover:bg-indigo-700 rounded-md cursor-pointer shrink-0"
                    >
                      Apply Lot to All ({newSerials.length})
                    </button>
                  </div>
                )}

                <div className="space-y-2">
                  {newSerials.map((row, idx) => (
                    <div
                      key={idx}
                      className="p-3 rounded-lg border border-slate-200 bg-slate-50/70 hover:border-slate-300 transition-colors space-y-2"
                    >
                      <div className="flex flex-col sm:flex-row gap-2 sm:items-center">
                        <div className="w-6 text-center text-xs font-mono font-bold text-slate-400">
                          #{idx + 1}
                        </div>

                        {/* Serial Number Input */}
                        <div className="flex-1">
                          <label className="text-[10px] font-semibold text-slate-500 uppercase block mb-0.5">
                            Unique Serial No. *
                          </label>
                          <input
                            type="text"
                            required
                            value={row.serialNo}
                            onChange={(e) => handleRowChange(idx, 'serialNo', e.target.value)}
                            placeholder={`e.g. ${serialPrefix}-${modelName.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 6) || 'MODEL'}-001`}
                            className="w-full px-2.5 py-1.5 text-xs font-mono font-bold text-blue-800 bg-white border border-slate-300 rounded focus:border-blue-500 focus:outline-none"
                          />
                        </div>

                        {isVehicle && (
                          <div className="w-full sm:w-32">
                            <label className="text-[10px] font-semibold text-slate-500 uppercase block mb-0.5">
                              Colour
                            </label>
                            {modelColours.some((c) => c.toLowerCase() === row.batchNo.toLowerCase()) ? (
                              <select
                                value={
                                  modelColours.find((c) => c.toLowerCase() === row.batchNo.toLowerCase()) ||
                                  row.batchNo
                                }
                                onChange={(e) => {
                                  const val = e.target.value;
                                  handleRowChange(idx, 'batchNo', val === '__custom__' ? '' : val);
                                }}
                                className="w-full px-2 py-1.5 text-xs font-semibold text-slate-800 bg-white border border-slate-300 rounded focus:border-blue-500 focus:outline-none"
                              >
                                {modelColours.map((colName) => (
                                  <option key={colName} value={colName}>
                                    {colName}
                                  </option>
                                ))}
                                <option value="__custom__">+ Custom Colour...</option>
                              </select>
                            ) : (
                              <div className="flex gap-1">
                                <input
                                  type="text"
                                  placeholder="Colour"
                                  value={row.batchNo}
                                  onChange={(e) => handleRowChange(idx, 'batchNo', e.target.value)}
                                  className="w-full px-2 py-1.5 text-xs font-semibold text-slate-800 bg-white border border-slate-300 rounded focus:border-blue-500 focus:outline-none"
                                />
                                <button
                                  type="button"
                                  onClick={() => handleRowChange(idx, 'batchNo', defaultVehicleColour)}
                                  className="px-1.5 py-1 text-[10px] bg-slate-100 hover:bg-slate-200 border border-slate-300 rounded text-slate-600 cursor-pointer"
                                  title="Switch back to preset colours"
                                >
                                  ×
                                </button>
                              </div>
                            )}
                          </div>
                        )}

                        {/* Inward / Dealer / Brought By */}
                        <div className="flex-1">
                          <label className="text-[10px] font-semibold text-slate-500 uppercase block mb-0.5">
                            Received From / Dealer / Person
                          </label>
                          <input
                            type="text"
                            value={row.inwardPartner}
                            onChange={(e) => handleRowChange(idx, 'inwardPartner', e.target.value)}
                            placeholder="e.g. Luvkush / Service Center"
                            className="w-full px-2.5 py-1.5 text-xs text-slate-800 bg-white border border-slate-300 rounded focus:border-blue-500 focus:outline-none"
                          />
                        </div>

                        {/* Remarks / Cause */}
                        <div className="flex-1">
                          <label className="text-[10px] font-semibold text-slate-500 uppercase block mb-0.5">
                            Cause / Source Remarks
                          </label>
                          <input
                            type="text"
                            value={row.inwardCause}
                            onChange={(e) => handleRowChange(idx, 'inwardCause', e.target.value)}
                            placeholder="e.g. Arrived from workshop"
                            className="w-full px-2.5 py-1.5 text-xs text-slate-800 bg-white border border-slate-300 rounded focus:border-blue-500 focus:outline-none"
                          />
                        </div>

                        {/* Delete row */}
                        <div className="sm:pt-4">
                          <button
                            type="button"
                            onClick={() => handleRemoveRow(idx)}
                            className="p-1.5 text-slate-400 hover:text-rose-600 rounded cursor-pointer"
                            title="Remove row"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </div>

                      {requiresLot && (
                        <div className="sm:pl-8">
                          <label className="text-[10px] font-bold text-indigo-900 uppercase block mb-0.5">
                            Container No. / Lot No. *
                          </label>
                          <input
                            type="text"
                            required
                            value={row.containerLotNo}
                            onChange={(e) =>
                              handleRowChange(idx, 'containerLotNo', e.target.value.toUpperCase())
                            }
                            placeholder="Mandatory: e.g. CONT-01 or LOT-NOV26-A"
                            className="w-full px-2.5 py-1 text-xs font-mono font-bold text-indigo-950 bg-white border border-indigo-300 rounded focus:border-indigo-500 focus:outline-none uppercase"
                          />
                        </div>
                      )}

                      {isVehicle && (
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 sm:pl-8">
                          <div>
                            <label className="text-[10px] font-semibold text-slate-500 uppercase block mb-0.5">
                              Chassis No.
                            </label>
                            <input
                              type="text"
                              value={row.chassisNo}
                              onChange={(e) => handleRowChange(idx, 'chassisNo', e.target.value)}
                              placeholder="Chassis No."
                              className="w-full px-2.5 py-1 text-xs font-mono font-semibold text-slate-800 bg-white border border-slate-300 rounded focus:border-blue-500 focus:outline-none uppercase"
                            />
                          </div>
                          <div>
                            <label className="text-[10px] font-semibold text-slate-500 uppercase block mb-0.5">
                              Motor No.
                            </label>
                            <input
                              type="text"
                              value={row.motorNo}
                              onChange={(e) => handleRowChange(idx, 'motorNo', e.target.value)}
                              placeholder="Motor No."
                              className="w-full px-2.5 py-1 text-xs font-mono font-semibold text-cyan-900 bg-white border border-slate-300 rounded focus:border-blue-500 focus:outline-none uppercase"
                            />
                          </div>
                          <div>
                            <label className="text-[10px] font-semibold text-slate-500 uppercase block mb-0.5">
                              Controller No.
                            </label>
                            <input
                              type="text"
                              value={row.controllerNo}
                              onChange={(e) => handleRowChange(idx, 'controllerNo', e.target.value)}
                              placeholder="Controller No."
                              className="w-full px-2.5 py-1 text-xs font-mono font-semibold text-violet-900 bg-white border border-slate-300 rounded focus:border-blue-500 focus:outline-none uppercase"
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  ))}

                  {newSerials.length === 0 && (
                    <div className="text-center py-6 text-slate-500 text-xs">
                      No serial rows yet. Click "Add Another Serial" to enter serial numbers.
                    </div>
                  )}
                </div>
              </div>

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-200">
                <button
                  type="button"
                  onClick={onClose}
                  className="px-4 py-2 text-xs font-semibold text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-100 transition-colors cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={newSerials.length === 0}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-bold text-slate-950 bg-amber-400 hover:bg-amber-300 rounded-lg transition-colors shadow-xs cursor-pointer disabled:opacity-50"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>Save & Register Serials ({newSerials.length})</span>
                </button>
              </div>
            </form>
          )}

          {/* TAB 2: Manage & Edit Existing Serials */}
          {activeTab === 'manage_existing' && !editingSerial && (
            <div className="space-y-3">
              <div className="flex items-center justify-between text-xs">
                <span className="font-bold text-slate-800">
                  Existing {entityPluralCap} Tracked for {modelName} ({existingSerials.length})
                </span>
                <span className="text-slate-500">Click any {entityLower} to edit or update status</span>
              </div>

              {existingSerials.length === 0 ? (
                <div className="py-8 text-center text-slate-500 text-xs">
                  No serial numbers have been recorded for this model yet.
                </div>
              ) : (
                <div className="border border-slate-200 rounded-lg overflow-hidden divide-y divide-slate-100">
                  {existingSerials.map((item) => (
                    <div
                      key={item.serialNo}
                      className="p-3 bg-white hover:bg-slate-50/80 transition-colors flex items-center justify-between gap-3 text-xs"
                    >
                      <div className="flex items-center gap-3">
                        <Barcode className="w-4 h-4 text-blue-600 shrink-0" />
                        <div>
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-mono font-bold text-blue-700 text-sm">
                              {item.serialNo}
                            </span>
                            {isVehicle && item.batchNo && item.batchNo !== item.modelName && (
                              <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-emerald-50 text-emerald-800 border border-emerald-200">
                                {item.batchNo}
                              </span>
                            )}
                            {item.containerLotNo && (
                              <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-indigo-50 text-indigo-800 border border-indigo-200">
                                Lot: {item.containerLotNo}
                              </span>
                            )}
                            <span
                              className={`px-2 py-0.5 rounded text-[10px] font-bold capitalize ${
                                item.status === 'in_stock'
                                  ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                                  : item.status === 'dispatched'
                                  ? 'bg-slate-100 text-slate-700 border border-slate-200'
                                  : item.status === 'in_repair'
                                  ? 'bg-amber-50 text-amber-800 border border-amber-200'
                                  : item.status === 'lead_acid'
                                  ? 'bg-teal-50 text-teal-800 border border-teal-200'
                                  : 'bg-blue-50 text-blue-800 border border-blue-200'
                              }`}
                            >
                              {item.status.replace('_', ' ')}
                            </span>
                          </div>

                          {(item.chassisNo || item.motorNo || item.controllerNo) && (
                            <div className="flex flex-wrap items-center gap-1.5 mt-1 font-mono text-[10px]">
                              {item.chassisNo && (
                                <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-800 border border-slate-200 font-semibold">
                                  CHS: {item.chassisNo}
                                </span>
                              )}
                              {item.motorNo && (
                                <span className="px-1.5 py-0.5 rounded bg-cyan-50 text-cyan-900 border border-cyan-200 font-semibold">
                                  MOT: {item.motorNo}
                                </span>
                              )}
                              {item.controllerNo && (
                                <span className="px-1.5 py-0.5 rounded bg-violet-50 text-violet-900 border border-violet-200 font-semibold">
                                  CTRL: {item.controllerNo}
                                </span>
                              )}
                            </div>
                          )}

                          <div className="text-[11px] text-slate-500 mt-0.5 space-x-2">
                            <span>In: {item.inwardDate}</span>
                            {item.inwardPartner && <span>· By: {item.inwardPartner}</span>}
                            {item.outwardPartner && (
                              <span className="text-rose-700 font-semibold">
                                · To: {item.outwardPartner} ({item.outwardDate})
                              </span>
                            )}
                          </div>
                        </div>
                      </div>

                      <button
                        onClick={() => startEdit(item)}
                        className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold text-slate-700 bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded-lg transition-colors cursor-pointer shrink-0"
                      >
                        <Edit2 className="w-3 h-3 text-blue-600" />
                        <span>Edit / Update</span>
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* EDIT SERIAL SUBFORM */}
          {editingSerial && (
            <form onSubmit={handleSaveEdit} className="space-y-4">
              <div className="flex items-center justify-between p-3 bg-blue-50 border border-blue-200 rounded-lg text-xs">
                <div>
                  <span className="font-bold text-blue-900 block">
                    Editing {entityCap}: {editingSerial.serialNo}
                  </span>
                  <span className="text-[11px] text-blue-700">
                    {isVehicle ? 'Model' : 'Batch / Model'}: {modelName}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setEditingSerial(null)}
                  className="text-xs text-blue-700 hover:underline font-semibold cursor-pointer"
                >
                  ← Back to List
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <div>
                  <label className="text-[11px] font-semibold text-slate-600 block mb-1">
                    Serial Number *
                  </label>
                  <input
                    type="text"
                    required
                    value={editForm.newSerialNo}
                    onChange={(e) => setEditForm({ ...editForm, newSerialNo: e.target.value })}
                    className="w-full px-3 py-1.5 font-mono font-bold text-slate-900 border border-slate-300 rounded-lg focus:outline-none focus:ring-1 focus:ring-blue-500"
                  />
                </div>

                {isVehicle && (
                  <div>
                    <label className="text-[11px] font-semibold text-slate-600 block mb-1">
                      Colour
                    </label>
                    {modelColours.some((c) => c.toLowerCase() === editForm.batchNo.toLowerCase()) ? (
                      <select
                        value={
                          modelColours.find((c) => c.toLowerCase() === editForm.batchNo.toLowerCase()) ||
                          editForm.batchNo
                        }
                        onChange={(e) => {
                          const val = e.target.value;
                          setEditForm({
                            ...editForm,
                            batchNo: val === '__custom__' ? '' : val,
                          });
                        }}
                        className="w-full px-3 py-1.5 border border-slate-300 rounded-lg focus:outline-none focus:ring-1 focus:ring-blue-500 font-semibold"
                      >
                        {modelColours.map((c) => (
                          <option key={c} value={c}>
                            {c}
                          </option>
                        ))}
                        <option value="__custom__">+ Custom Colour...</option>
                      </select>
                    ) : (
                      <div className="flex gap-1.5">
                        <input
                          type="text"
                          placeholder="Custom colour"
                          value={editForm.batchNo}
                          onChange={(e) => setEditForm({ ...editForm, batchNo: e.target.value })}
                          className="w-full px-3 py-1.5 border border-slate-300 rounded-lg focus:outline-none focus:ring-1 focus:ring-blue-500 font-semibold"
                        />
                        <button
                          type="button"
                          onClick={() => setEditForm({ ...editForm, batchNo: defaultVehicleColour })}
                          className="px-2 py-1 text-xs bg-slate-100 hover:bg-slate-200 border border-slate-300 rounded-lg text-slate-700 cursor-pointer"
                          title="Preset colours"
                        >
                          List
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {(isVehicle ||
                  Boolean(
                    editingSerial.chassisNo || editingSerial.motorNo || editingSerial.controllerNo
                  )) && (
                  <div className="sm:col-span-2 grid grid-cols-1 sm:grid-cols-3 gap-2.5 p-2.5 rounded-lg bg-slate-50 border border-slate-200">
                    <div>
                      <label className="text-[11px] font-semibold text-slate-600 block mb-1">
                        Chassis No.
                      </label>
                      <input
                        type="text"
                        value={editForm.chassisNo}
                        onChange={(e) => setEditForm({ ...editForm, chassisNo: e.target.value })}
                        placeholder="Chassis No."
                        className="w-full px-2.5 py-1.5 font-mono font-semibold text-slate-900 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-1 focus:ring-blue-500 uppercase"
                      />
                    </div>
                    <div>
                      <label className="text-[11px] font-semibold text-slate-600 block mb-1">
                        Motor No.
                      </label>
                      <input
                        type="text"
                        value={editForm.motorNo}
                        onChange={(e) => setEditForm({ ...editForm, motorNo: e.target.value })}
                        placeholder="Motor No."
                        className="w-full px-2.5 py-1.5 font-mono font-semibold text-cyan-900 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-1 focus:ring-blue-500 uppercase"
                      />
                    </div>
                    <div>
                      <label className="text-[11px] font-semibold text-slate-600 block mb-1">
                        Controller No.
                      </label>
                      <input
                        type="text"
                        value={editForm.controllerNo}
                        onChange={(e) =>
                          setEditForm({ ...editForm, controllerNo: e.target.value })
                        }
                        placeholder="Controller No."
                        className="w-full px-2.5 py-1.5 font-mono font-semibold text-violet-900 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-1 focus:ring-blue-500 uppercase"
                      />
                    </div>
                  </div>
                )}

                {requiresLot && (
                  <div>
                    <label className="text-[11px] font-semibold text-indigo-900 block mb-1">
                      Container No. / Lot No.
                    </label>
                    <input
                      type="text"
                      value={editForm.containerLotNo}
                      onChange={(e) =>
                        setEditForm({
                          ...editForm,
                          containerLotNo: e.target.value.toUpperCase(),
                        })
                      }
                      placeholder="e.g. CONT-01 or LOT-NOV26-A"
                      className="w-full px-3 py-1.5 font-mono font-bold text-indigo-950 border border-indigo-300 rounded-lg focus:outline-none focus:ring-1 focus:ring-indigo-500 uppercase"
                    />
                  </div>
                )}

                <div>
                  <label className="text-[11px] font-semibold text-slate-600 block mb-1">
                    Current Status
                  </label>
                  <select
                    value={editForm.status}
                    onChange={(e) =>
                      setEditForm({ ...editForm, status: e.target.value as any })
                    }
                    className="w-full px-3 py-1.5 border border-slate-300 rounded-lg focus:outline-none focus:ring-1 focus:ring-blue-500 font-semibold"
                  >
                    <option value="in_stock">In Stock (Available in Inventory)</option>
                    <option value="dispatched">Dispatched (Out to Customer / Vehicle / Dealer)</option>
                    <option value="in_repair">
                      {isVehicle ? 'Old Vehicle (Repair / Exchange)' : 'In Repair (Under service)'}
                    </option>
                    <option value="service_standby">
                      {isVehicle
                        ? getSpecialModelLabel('service', category)
                        : `Service Standby (Temporary swap ${entityLower})`}
                    </option>
                    {hasLeadAcidPool(category) && (
                      <option value="lead_acid">
                        {getSpecialModelLabel('lead_acid', category, 'short')} (Lead Acid Battery Pool)
                      </option>
                    )}
                  </select>
                </div>

                <div>
                  <label className="text-[11px] font-semibold text-slate-600 block mb-1">
                    Inward Date
                  </label>
                  <input
                    type="text"
                    value={editForm.inwardDate}
                    onChange={(e) => setEditForm({ ...editForm, inwardDate: e.target.value })}
                    placeholder="DD-MM-YYYY"
                    className="w-full px-3 py-1.5 border border-slate-300 rounded-lg font-mono"
                  />
                </div>

                <div>
                  <label className="text-[11px] font-semibold text-slate-600 block mb-1">
                    Brought By / Dealer Source
                  </label>
                  <input
                    type="text"
                    value={editForm.inwardPartner}
                    onChange={(e) => setEditForm({ ...editForm, inwardPartner: e.target.value })}
                    placeholder="e.g. Luvkush (Service center)"
                    className="w-full px-3 py-1.5 border border-slate-300 rounded-lg"
                  />
                </div>

                <div className="sm:col-span-2">
                  <label className="text-[11px] font-semibold text-slate-600 block mb-1">
                    Inward Cause / Remarks
                  </label>
                  <input
                    type="text"
                    value={editForm.inwardCause}
                    onChange={(e) => setEditForm({ ...editForm, inwardCause: e.target.value })}
                    placeholder="e.g. Arrived from workshop for charging"
                    className="w-full px-3 py-1.5 border border-slate-300 rounded-lg"
                  />
                </div>

                {/* Outward section if dispatched */}
                {editForm.status === 'dispatched' && (
                  <>
                    <div className="sm:col-span-2 pt-2 border-t border-slate-200">
                      <span className="font-bold text-rose-800 text-[11px] uppercase tracking-wider block">
                        Outward Dispatched Details
                      </span>
                    </div>

                    <div>
                      <label className="text-[11px] font-semibold text-slate-600 block mb-1">
                        Outward Date
                      </label>
                      <input
                        type="text"
                        value={editForm.outwardDate}
                        onChange={(e) => setEditForm({ ...editForm, outwardDate: e.target.value })}
                        placeholder="DD-MM-YYYY"
                        className="w-full px-3 py-1.5 border border-rose-300 rounded-lg font-mono"
                      />
                    </div>

                    <div>
                      <label className="text-[11px] font-semibold text-slate-600 block mb-1">
                        Customer Vehicle / Dealer Name
                      </label>
                      <input
                        type="text"
                        value={editForm.outwardPartner}
                        onChange={(e) => setEditForm({ ...editForm, outwardPartner: e.target.value })}
                        placeholder="e.g. Sonu Bhaiya - Vehicle MP07-GA-1234"
                        className="w-full px-3 py-1.5 border border-rose-300 rounded-lg"
                      />
                    </div>

                    <div className="sm:col-span-2">
                      <label className="text-[11px] font-semibold text-slate-600 block mb-1">
                        Outward Cause / Remarks
                      </label>
                      <input
                        type="text"
                        value={editForm.outwardCause}
                        onChange={(e) => setEditForm({ ...editForm, outwardCause: e.target.value })}
                        placeholder="e.g. Fitted into vehicle at Morar workshop"
                        className="w-full px-3 py-1.5 border border-rose-300 rounded-lg"
                      />
                    </div>
                  </>
                )}
              </div>

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-200">
                <button
                  type="button"
                  onClick={() => setEditingSerial(null)}
                  className="px-4 py-2 text-xs font-semibold text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-100 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-bold text-white bg-blue-600 hover:bg-blue-700 rounded-lg shadow-xs cursor-pointer"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>Update {entityCap} Details</span>
                </button>
              </div>
            </form>
          )}
        </div>
      </div>

      <BarcodeScannerModal
        isOpen={isScannerOpen}
        onClose={() => setIsScannerOpen(false)}
        initialModelName={modelName}
        onScanComplete={handleScanComplete}
        category={category}
      />
    </div>
  );
};
