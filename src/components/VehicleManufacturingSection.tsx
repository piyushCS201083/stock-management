import React, { useState, useMemo, useEffect } from 'react';
import {
  BatteryColumn,
  BatterySerialItem,
  FACTORY_BRANCH_ID,
  ManufacturingRecord,
  StockCategoryId,
  getVehicleColoursForModel,
} from '../types/stock';
  import {
  ExecuteManufacturingResult,
  AiSerialScanResult,
  apiExecuteVehicleManufacturing,
} from '../services/api';
import { AiSerialCameraModal } from './AiSerialCameraModal';
import {
  fromISODateString,
  getIndianTodayDate,
  getIndianTodayISODate,
  isAfterTodayIST,
  toISODateString,
} from '../utils/date';
import {
  Factory,
  Wrench,
  Car,
  Shield,
  Cog,
  Cpu,
  PlusCircle,
  MinusCircle,
  CheckCircle2,
  AlertCircle,
  Calendar,
  ChevronDown,
  ChevronUp,
  History,
  X,
  Loader2,
  Sparkles,
  Camera,
  Search,
  Link2,
} from 'lucide-react';

interface VehicleManufacturingSectionProps {
  activeBranchId: string;
  currentDate: string;
  vehicleColumns: BatteryColumn[];
  chassisSerials: Record<string, BatterySerialItem>;
  motorSerials: Record<string, BatterySerialItem>;
  controllerSerials: Record<string, BatterySerialItem>;
  manufacturingLogs: ManufacturingRecord[];
  vehicleClosingTotal: number;
  chassisClosingTotal: number;
  motorClosingTotal: number;
  controllerClosingTotal: number;
  onManufactureSuccess: (result: ExecuteManufacturingResult) => void;
  onSelectVehicleSerial?: (serialNo: string) => void;
  onSelectCategory?: (cat: StockCategoryId) => void;
  showToast?: (msg: string) => void;
}

export const VehicleManufacturingSection: React.FC<VehicleManufacturingSectionProps> = ({
  activeBranchId,
  currentDate,
  vehicleColumns,
  chassisSerials,
  motorSerials,
  controllerSerials,
  manufacturingLogs,
  vehicleClosingTotal,
  chassisClosingTotal,
  motorClosingTotal,
  controllerClosingTotal,
  onManufactureSuccess,
  onSelectVehicleSerial,
  onSelectCategory,
  showToast,
}) => {
  const [isFormOpen, setIsFormOpen] = useState(false);
  const [isLogExpanded, setIsLogExpanded] = useState(false);

  const todayIST = getIndianTodayDate();
  const todayISO = getIndianTodayISODate();

  const defaultModel = vehicleColumns[0] || { id: 'vista', name: 'Vista' };
  const [modelId, setModelId] = useState<string>(defaultModel.id);
  const [colour, setColour] = useState<string>(
    () => getVehicleColoursForModel(defaultModel.id, defaultModel.name)[0] || 'Black'
  );
  const [isCustomColour, setIsCustomColour] = useState(false);
  const [chassisNo, setChassisNo] = useState('');
  const [motorNo, setMotorNo] = useState('');
  const [controllerNo, setControllerNo] = useState('');
  const [mfgDate, setMfgDate] = useState<string>(
    currentDate && !isAfterTodayIST(currentDate) ? currentDate : todayIST
  );
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [aiCameraTarget, setAiCameraTarget] = useState<'chassis' | 'motor' | 'controller' | null>(null);
  const [logSearchQuery, setLogSearchQuery] = useState('');

  useEffect(() => {
    if (isFormOpen) {
      setFormError(null);
      setAiCameraTarget(null);
      setMfgDate(currentDate && !isAfterTodayIST(currentDate) ? currentDate : todayIST);
      if (vehicleColumns.length > 0 && !vehicleColumns.some((c) => c.id === modelId)) {
        const first = vehicleColumns[0];
        setModelId(first.id);
        const cols = getVehicleColoursForModel(first.id, first.name);
        setColour(cols[0] || 'Black');
        setIsCustomColour(false);
      }
    } else {
      setAiCameraTarget(null);
    }
  }, [isFormOpen, currentDate, todayIST, vehicleColumns, modelId]);

  const selectedModel = useMemo(
    () => vehicleColumns.find((c) => c.id === modelId) || vehicleColumns[0] || { id: modelId, name: modelId },
    [vehicleColumns, modelId]
  );

  const colourPresets = useMemo(
    () => getVehicleColoursForModel(selectedModel.id, selectedModel.name),
    [selectedModel.id, selectedModel.name]
  );

  const filterFactoryInStockForModel = (
    map: Record<string, BatterySerialItem>,
    model: { id: string; name: string }
  ): BatterySerialItem[] => {
    const targetId = (model.id || '').trim().toLowerCase();
    const targetName = (model.name || '').trim().toLowerCase();
    return Object.values(map)
      .filter((s) => {
        if (!s || (s.branchId || FACTORY_BRANCH_ID) !== FACTORY_BRANCH_ID || s.status !== 'in_stock') {
          return false;
        }
        const mId = (s.modelId || '').trim().toLowerCase();
        const mName = (s.modelName || '').trim().toLowerCase();
        const bName = (s.batchNo || '').trim().toLowerCase();
        if (targetId && mId === targetId) return true;
        if (targetName && (mName === targetName || bName === targetName)) return true;
        return false;
      })
      .sort((a, b) => a.serialNo.localeCompare(b.serialNo));
  };

  const inStockChassis = useMemo(
    () => filterFactoryInStockForModel(chassisSerials, selectedModel),
    [chassisSerials, selectedModel]
  );

  const inStockMotors = useMemo(
    () => filterFactoryInStockForModel(motorSerials, selectedModel),
    [motorSerials, selectedModel]
  );

  const inStockControllers = useMemo(
    () => filterFactoryInStockForModel(controllerSerials, selectedModel),
    [controllerSerials, selectedModel]
  );

  const filteredManufacturingLogs = useMemo(() => {
    const q = logSearchQuery.trim().toLowerCase();
    if (!q) return manufacturingLogs;
    return manufacturingLogs.filter((log) =>
      [
        log.vehicleSerialNo,
        log.chassisNo,
        log.motorNo,
        log.controllerNo,
        log.modelName,
        log.colour,
        log.date,
      ].some((val) => val && String(val).toLowerCase().includes(q))
    );
  }, [manufacturingLogs, logSearchQuery]);

  const handleAiCameraDetected = (result: AiSerialScanResult) => {
    const incoming = (
      result.serialNos && result.serialNos.length > 0
        ? result.serialNos
        : (result.serialNo || '').split(/[\n,;]+/)
    )
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);

    const detectedSerial = incoming[0] || '';
    if (detectedSerial && aiCameraTarget) {
      if (aiCameraTarget === 'chassis') setChassisNo(detectedSerial);
      else if (aiCameraTarget === 'motor') setMotorNo(detectedSerial);
      else if (aiCameraTarget === 'controller') setControllerNo(detectedSerial);
    }
    setAiCameraTarget(null);
  };

  if (activeBranchId !== FACTORY_BRANCH_ID) {
    return null;
  }

  const handleModelChange = (nextModelId: string) => {
    setModelId(nextModelId);
    const nextModel = vehicleColumns.find((c) => c.id === nextModelId);
    const nextPresets = getVehicleColoursForModel(nextModelId, nextModel?.name);
    setIsCustomColour(false);
    setColour(nextPresets[0] || 'Black');
  };

  const handleManufactureSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    const cleanChassis = chassisNo.trim().toUpperCase();
    const cleanMotor = motorNo.trim().toUpperCase();
    const cleanController = controllerNo.trim().toUpperCase();
    const cleanColour = colour.trim();

    if (!cleanChassis) {
      setFormError('Please enter Chassis No.');
      return;
    }
    if (!cleanMotor) {
      setFormError('Please enter Motor No.');
      return;
    }
    if (!cleanController) {
      setFormError('Please enter Controller No.');
      return;
    }
    if (!cleanColour) {
      setFormError('Please select or enter a Colour.');
      return;
    }

    setSubmitting(true);
    try {
      const result = await apiExecuteVehicleManufacturing({
        date: mfgDate,
        modelId: selectedModel.id,
        modelName: selectedModel.name,
        colour: cleanColour,
        chassisNo: cleanChassis,
        motorNo: cleanMotor,
        controllerNo: cleanController,
        notes: notes.trim() || undefined,
      });

      if (!result.success || !result.data) {
        setFormError(result.error || 'Could not complete manufacturing entry.');
        return;
      }

      onManufactureSuccess(result.data);
      setChassisNo('');
      setMotorNo('');
      setControllerNo('');
      setNotes('');
      setIsFormOpen(false);
      showToast?.(
        result.isLocalMode || result.connectionState !== 'supabase_connected'
          ? `⚠ Manufactured 1 ${selectedModel.name} (${cleanColour}) in Local Mode (Dev — NOT Supabase) — ID: ${cleanChassis}`
          : `✓ Manufactured 1 ${selectedModel.name} (${cleanColour}) & saved to Supabase — ID: ${cleanChassis}`
      );
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Manufacturing failed.');
    } finally {
      setSubmitting(false);
    }
  };

  const cleanChassisUpper = chassisNo.trim().toUpperCase();
  const cleanMotorUpper = motorNo.trim().toUpperCase();
  const cleanControllerUpper = controllerNo.trim().toUpperCase();
  const chassisMatch = cleanChassisUpper ? chassisSerials[cleanChassisUpper] : undefined;
  const motorMatch = cleanMotorUpper ? motorSerials[cleanMotorUpper] : undefined;
  const controllerMatch = cleanControllerUpper ? controllerSerials[cleanControllerUpper] : undefined;

  return (
    <section className="bg-white border-2 border-indigo-200 rounded-2xl shadow-sm overflow-hidden">
      {/* Factory Assembly Banner */}
      <div className="bg-gradient-to-r from-slate-900 via-indigo-950 to-slate-900 text-white p-4 sm:p-5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="space-y-1.5">
            <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-indigo-500/20 border border-indigo-400/40 text-indigo-200 text-[11px] font-bold">
              <Factory className="w-3.5 h-3.5 text-amber-400" />
              <span>5 - Vehicle Manufacturing Factory · Assembly Line</span>
            </div>
            <h2 className="text-base sm:text-lg font-black tracking-tight text-white">
              Vehicle Manufacturing &amp; Component Assembly
            </h2>
            <p className="text-xs text-slate-300 max-w-2xl">
              Fit a <strong>Chassis No.</strong>, <strong>Motor No.</strong>, and{' '}
              <strong>Controller No.</strong> into a unified vehicle identity. Manufacturing automatically
              inwards <strong>+1 Vehicle</strong> and deducts <strong>-1 Chassis</strong>,{' '}
              <strong>-1 Motor</strong>, and <strong>-1 Controller</strong> from factory stock.
            </p>
          </div>

          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={() => setIsFormOpen(true)}
              className="inline-flex items-center justify-center gap-2 px-5 py-3 text-sm font-black text-slate-950 bg-amber-400 hover:bg-amber-300 active:scale-[0.99] rounded-xl shadow-lg shadow-amber-500/20 border border-amber-300 transition-all cursor-pointer"
            >
              <Wrench className="w-4 h-4 text-slate-950" />
              <span>Start Manufacturing</span>
            </button>
          </div>
        </div>

        {/* Live Assembly Component Stock Strip */}
        <div className="mt-4 pt-3.5 border-t border-white/10 grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
          <button
            type="button"
            onClick={() => onSelectCategory?.('vehicle')}
            className="flex items-center justify-between px-3 py-2 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-400/30 text-left transition-colors cursor-pointer"
          >
            <span className="flex items-center gap-1.5 text-emerald-200 font-semibold">
              <Car className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
              <span>Vehicle Stock</span>
            </span>
            <span className="font-mono font-black text-white tabular-nums">{vehicleClosingTotal}</span>
          </button>

          <button
            type="button"
            onClick={() => onSelectCategory?.('chassis')}
            className="flex items-center justify-between px-3 py-2 rounded-lg bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-400/30 text-left transition-colors cursor-pointer"
          >
            <span className="flex items-center gap-1.5 text-cyan-200 font-semibold">
              <Shield className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
              <span>Chassis Stock</span>
            </span>
            <span className="font-mono font-black text-white tabular-nums">{chassisClosingTotal}</span>
          </button>

          <button
            type="button"
            onClick={() => onSelectCategory?.('motor')}
            className="flex items-center justify-between px-3 py-2 rounded-lg bg-purple-500/15 hover:bg-purple-500/25 border border-purple-400/30 text-left transition-colors cursor-pointer"
          >
            <span className="flex items-center gap-1.5 text-purple-200 font-semibold">
              <Cog className="w-3.5 h-3.5 text-purple-400 shrink-0" />
              <span>Motor Stock</span>
            </span>
            <span className="font-mono font-black text-white tabular-nums">{motorClosingTotal}</span>
          </button>

          <button
            type="button"
            onClick={() => onSelectCategory?.('controller')}
            className="flex items-center justify-between px-3 py-2 rounded-lg bg-orange-500/15 hover:bg-orange-500/25 border border-orange-400/30 text-left transition-colors cursor-pointer"
          >
            <span className="flex items-center gap-1.5 text-orange-200 font-semibold">
              <Cpu className="w-3.5 h-3.5 text-orange-400 shrink-0" />
              <span>Controller Stock</span>
            </span>
            <span className="font-mono font-black text-white tabular-nums">{controllerClosingTotal}</span>
          </button>
        </div>
      </div>

      {/* Manufactured Vehicles Assembly Log Bar */}
      <div className="bg-slate-50 px-4 py-2.5 flex items-center justify-between border-t border-slate-200 text-xs">
        <button
          type="button"
          onClick={() => setIsLogExpanded((v) => !v)}
          className="inline-flex items-center gap-2 font-bold text-slate-800 hover:text-indigo-700 cursor-pointer"
        >
          <History className="w-3.5 h-3.5 text-indigo-600" />
          <span>Manufactured Vehicles Log ({manufacturingLogs.length})</span>
          {isLogExpanded ? (
            <ChevronUp className="w-3.5 h-3.5 text-slate-500" />
          ) : (
            <ChevronDown className="w-3.5 h-3.5 text-slate-500" />
          )}
        </button>

        {manufacturingLogs[0] && (
          <span className="text-[11px] text-slate-500 hidden sm:inline font-mono">
            Latest: <strong className="text-slate-800">{manufacturingLogs[0].vehicleSerialNo}</strong> (
            {manufacturingLogs[0].modelName} · {manufacturingLogs[0].colour})
          </span>
        )}
      </div>

      {isLogExpanded && (
        <div className="p-3 sm:p-4 bg-white border-t border-slate-200 space-y-3">
          {manufacturingLogs.length === 0 ? (
            <div className="p-5 text-center text-xs text-slate-500 bg-slate-50 rounded-xl border border-slate-200">
              No manufactured vehicles logged yet. Click <strong>Start Manufacturing</strong> above to assemble your first vehicle.
            </div>
          ) : (
            <>
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="relative flex-1">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={logSearchQuery}
                    onChange={(e) => setLogSearchQuery(e.target.value)}
                    placeholder="Search by Chassis No., Motor No., Controller No., or Model..."
                    className="w-full pl-8 pr-8 py-2 text-xs font-mono text-slate-900 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:bg-white focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
                  />
                  {logSearchQuery && (
                    <button
                      type="button"
                      onClick={() => setLogSearchQuery('')}
                      aria-label="Clear manufacturing log search"
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 p-0.5 text-slate-400 hover:text-slate-700 cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
                <span className="text-[11px] font-semibold text-slate-500 shrink-0">
                  Showing {filteredManufacturingLogs.length} of {manufacturingLogs.length}
                </span>
              </div>

              {filteredManufacturingLogs.length === 0 ? (
                <div className="p-5 text-center text-xs text-slate-500 bg-slate-50 rounded-xl border border-slate-200">
                  No manufactured vehicle matching <strong className="font-mono text-slate-800">&quot;{logSearchQuery.trim()}&quot;</strong>.
                </div>
              ) : (
                <div className="overflow-x-auto border border-slate-200 rounded-xl">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr className="bg-slate-100 text-slate-700 font-bold border-b border-slate-200">
                        <th className="py-2 px-3">Date</th>
                        <th className="py-2 px-3">Model &amp; Colour</th>
                        <th className="py-2 px-3">Unified Vehicle / Chassis No.</th>
                        <th className="py-2 px-3">Motor No.</th>
                        <th className="py-2 px-3">Controller No.</th>
                        <th className="py-2 px-3">By</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200">
                      {filteredManufacturingLogs.slice(0, 50).map((log) => (
                        <tr key={log.id} className="hover:bg-slate-50">
                          <td className="py-2 px-3 font-mono text-slate-700 whitespace-nowrap">{log.date}</td>
                          <td className="py-2 px-3 whitespace-nowrap">
                            <span className="font-bold text-slate-900">{log.modelName}</span>
                            {log.colour && (
                              <span className="ml-1.5 px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200 text-[10px] font-bold">
                                {log.colour}
                              </span>
                            )}
                          </td>
                          <td className="py-2 px-3 font-mono font-extrabold whitespace-nowrap">
                            {onSelectVehicleSerial ? (
                              <button
                                type="button"
                                onClick={() => onSelectVehicleSerial(log.vehicleSerialNo)}
                                className="text-blue-700 hover:underline cursor-pointer"
                                title="Inspect grouped Chassis, Motor & Controller serial lifecycle"
                              >
                                {log.vehicleSerialNo}
                              </button>
                            ) : (
                              <span className="text-blue-800">{log.vehicleSerialNo}</span>
                            )}
                          </td>
                          <td className="py-2 px-3 font-mono font-semibold text-purple-800 whitespace-nowrap">
                            {log.motorNo}
                          </td>
                          <td className="py-2 px-3 font-mono font-semibold text-orange-800 whitespace-nowrap">
                            {log.controllerNo}
                          </td>
                          <td className="py-2 px-3 font-mono text-[11px] text-slate-600 whitespace-nowrap">
                            {log.performedBy || '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* Start Manufacturing Modal Form */}
      {isFormOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-slate-950/75 backdrop-blur-xs overflow-y-auto overscroll-contain">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-300 w-full max-w-xl flex flex-col overflow-hidden my-auto max-h-[92vh]">
            <div className="flex items-center justify-between px-5 py-4 bg-slate-900 text-white shrink-0">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-amber-400 text-slate-950 flex items-center justify-center">
                  <Wrench className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm sm:text-base font-black">Manufacture Vehicle</h3>
                  <p className="text-[11px] text-slate-300">
                    Vehicle Manufacturing Factory · Unified Chassis + Motor + Controller
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => !submitting && setIsFormOpen(false)}
                className="p-1 rounded-lg text-slate-400 hover:text-white cursor-pointer"
                aria-label="Close manufacturing form"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleManufactureSubmit} className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4 text-xs">
              {formError && (
                <div
                  role="alert"
                  className="p-3 rounded-xl bg-rose-50 border border-rose-300 text-rose-900 font-semibold flex items-start gap-2"
                >
                  <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                  <span>{formError}</span>
                </div>
              )}

              {/* Model Name & Colour */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-800 mb-1">
                    Model Name <span className="text-rose-600">*</span>
                  </label>
                  <select
                    value={modelId}
                    onChange={(e) => handleModelChange(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white text-slate-900 font-bold focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  >
                    {vehicleColumns.map((col) => (
                      <option key={col.id} value={col.id}>
                        {col.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block font-bold text-slate-800 mb-1">
                    Colour <span className="text-rose-600">*</span>
                  </label>
                  <div className="space-y-1.5">
                    <select
                      value={isCustomColour ? '__custom__' : colourPresets.includes(colour) ? colour : '__custom__'}
                      onChange={(e) => {
                        if (e.target.value === '__custom__') {
                          setIsCustomColour(true);
                          setColour('');
                        } else {
                          setIsCustomColour(false);
                          setColour(e.target.value);
                        }
                      }}
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white text-slate-900 font-bold focus:outline-none focus:ring-2 focus:ring-indigo-500"
                    >
                      {colourPresets.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                      <option value="__custom__">Other / Custom Colour...</option>
                    </select>
                    {isCustomColour && (
                      <input
                        type="text"
                        required
                        placeholder="Enter custom colour"
                        value={colour}
                        onChange={(e) => setColour(e.target.value)}
                        className="w-full px-3 py-1.5 border border-slate-300 rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                      />
                    )}
                  </div>
                </div>
              </div>

              {/* Chassis No. */}
              <div className="p-3 bg-cyan-50/70 border border-cyan-200 rounded-xl space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <label className="font-bold text-cyan-950 flex items-center gap-1.5">
                    <Shield className="w-4 h-4 text-cyan-700" />
                    <span>Chassis No. *</span>
                  </label>
                  {cleanChassisUpper && (
                    <span
                      className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                        chassisMatch?.status === 'in_stock'
                          ? 'bg-emerald-100 text-emerald-800 border border-emerald-300'
                          : chassisMatch?.status === 'dispatched'
                          ? 'bg-rose-100 text-rose-800 border border-rose-300'
                          : 'bg-white text-cyan-800 border border-cyan-300'
                      }`}
                    >
                      {chassisMatch?.status === 'in_stock'
                        ? 'In Chassis Stock (will deduct)'
                        : chassisMatch?.status === 'dispatched'
                        ? 'Already Fitted / Dispatched'
                        : 'New / Auto-deduct from Chassis Stock'}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    required
                    list="factory-chassis-serials"
                    placeholder={`Enter or pick ${selectedModel.name} Chassis No.`}
                    value={chassisNo}
                    onChange={(e) => setChassisNo(e.target.value.toUpperCase())}
                    className="flex-1 min-w-0 px-3 py-2 border border-cyan-300 rounded-lg bg-white font-mono font-bold text-slate-900 uppercase focus:outline-none focus:ring-2 focus:ring-cyan-500"
                  />
                  <button
                    type="button"
                    onClick={() => setAiCameraTarget('chassis')}
                    title="Read Chassis No. with AI Camera"
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-bold text-white bg-indigo-600 hover:bg-indigo-700 rounded-lg shadow-xs whitespace-nowrap cursor-pointer shrink-0 transition-colors"
                  >
                    <Camera className="w-3.5 h-3.5" />
                    <span>AI Camera</span>
                  </button>
                </div>
                <datalist id="factory-chassis-serials">
                  {inStockChassis.map((s) => (
                    <option key={s.serialNo} value={s.serialNo}>
                      {s.modelName}
                    </option>
                  ))}
                </datalist>
                <div className="pt-1 border-t border-cyan-200/80 space-y-1.5">
                  <div className="flex items-center justify-between text-[11px] font-bold text-cyan-900">
                    <span>Available Chassis in Stock ({selectedModel.name})</span>
                    <span className="px-1.5 py-0.5 rounded bg-cyan-100 text-cyan-900 border border-cyan-300 font-mono text-[10px]">
                      {inStockChassis.length} in stock
                    </span>
                  </div>
                  {inStockChassis.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto pr-1">
                      {inStockChassis.map((s) => (
                        <button
                          key={s.serialNo}
                          type="button"
                          onClick={() => setChassisNo(s.serialNo)}
                          className={`px-2 py-1 rounded-md font-mono text-[11px] font-bold border cursor-pointer transition-colors ${
                            cleanChassisUpper === s.serialNo
                              ? 'bg-cyan-700 text-white border-cyan-800 shadow-xs'
                              : 'bg-white text-cyan-900 border-cyan-300 hover:bg-cyan-100'
                          }`}
                        >
                          {s.serialNo}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <p className="text-[11px] text-cyan-800/80">
                      No chassis serials currently in stock for {selectedModel.name}.
                    </p>
                  )}
                </div>
              </div>

              {/* Motor No. */}
              <div className="p-3 bg-purple-50/70 border border-purple-200 rounded-xl space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <label className="font-bold text-purple-950 flex items-center gap-1.5">
                    <Cog className="w-4 h-4 text-purple-700" />
                    <span>Motor No. *</span>
                  </label>
                  {cleanMotorUpper && (
                    <span
                      className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                        motorMatch?.status === 'in_stock'
                          ? 'bg-emerald-100 text-emerald-800 border border-emerald-300'
                          : motorMatch?.status === 'dispatched'
                          ? 'bg-rose-100 text-rose-800 border border-rose-300'
                          : 'bg-white text-purple-800 border border-purple-300'
                      }`}
                    >
                      {motorMatch?.status === 'in_stock'
                        ? 'In Motor Stock (will deduct)'
                        : motorMatch?.status === 'dispatched'
                        ? 'Already Fitted / Dispatched'
                        : 'New / Auto-deduct from Motor Stock'}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    required
                    list="factory-motor-serials"
                    placeholder={`Enter or pick ${selectedModel.name} Motor No.`}
                    value={motorNo}
                    onChange={(e) => setMotorNo(e.target.value.toUpperCase())}
                    className="flex-1 min-w-0 px-3 py-2 border border-purple-300 rounded-lg bg-white font-mono font-bold text-slate-900 uppercase focus:outline-none focus:ring-2 focus:ring-purple-500"
                  />
                  <button
                    type="button"
                    onClick={() => setAiCameraTarget('motor')}
                    title="Read Motor No. with AI Camera"
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-bold text-white bg-indigo-600 hover:bg-indigo-700 rounded-lg shadow-xs whitespace-nowrap cursor-pointer shrink-0 transition-colors"
                  >
                    <Camera className="w-3.5 h-3.5" />
                    <span>AI Camera</span>
                  </button>
                </div>
                <datalist id="factory-motor-serials">
                  {inStockMotors.map((s) => (
                    <option key={s.serialNo} value={s.serialNo}>
                      {s.modelName}
                    </option>
                  ))}
                </datalist>
                <div className="pt-1 border-t border-purple-200/80 space-y-1.5">
                  <div className="flex items-center justify-between text-[11px] font-bold text-purple-900">
                    <span>Available Motors in Stock ({selectedModel.name})</span>
                    <span className="px-1.5 py-0.5 rounded bg-purple-100 text-purple-900 border border-purple-300 font-mono text-[10px]">
                      {inStockMotors.length} in stock
                    </span>
                  </div>
                  {inStockMotors.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto pr-1">
                      {inStockMotors.map((s) => (
                        <button
                          key={s.serialNo}
                          type="button"
                          onClick={() => setMotorNo(s.serialNo)}
                          className={`px-2 py-1 rounded-md font-mono text-[11px] font-bold border cursor-pointer transition-colors ${
                            cleanMotorUpper === s.serialNo
                              ? 'bg-purple-700 text-white border-purple-800 shadow-xs'
                              : 'bg-white text-purple-900 border-purple-300 hover:bg-purple-100'
                          }`}
                        >
                          {s.serialNo}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <p className="text-[11px] text-purple-800/80">
                      No motor serials currently in stock for {selectedModel.name}.
                    </p>
                  )}
                </div>
              </div>

              {/* Controller No. */}
              <div className="p-3 bg-orange-50/70 border border-orange-200 rounded-xl space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <label className="font-bold text-orange-950 flex items-center gap-1.5">
                    <Cpu className="w-4 h-4 text-orange-700" />
                    <span>Controller No. *</span>
                  </label>
                  {cleanControllerUpper && (
                    <span
                      className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                        controllerMatch?.status === 'in_stock'
                          ? 'bg-emerald-100 text-emerald-800 border border-emerald-300'
                          : controllerMatch?.status === 'dispatched'
                          ? 'bg-rose-100 text-rose-800 border border-rose-300'
                          : 'bg-white text-orange-800 border border-orange-300'
                      }`}
                    >
                      {controllerMatch?.status === 'in_stock'
                        ? 'In Controller Stock (will deduct)'
                        : controllerMatch?.status === 'dispatched'
                        ? 'Already Fitted / Dispatched'
                        : 'New / Auto-deduct from Controller Stock'}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    required
                    list="factory-controller-serials"
                    placeholder={`Enter or pick ${selectedModel.name} Controller No.`}
                    value={controllerNo}
                    onChange={(e) => setControllerNo(e.target.value.toUpperCase())}
                    className="flex-1 min-w-0 px-3 py-2 border border-orange-300 rounded-lg bg-white font-mono font-bold text-slate-900 uppercase focus:outline-none focus:ring-2 focus:ring-orange-500"
                  />
                  <button
                    type="button"
                    onClick={() => setAiCameraTarget('controller')}
                    title="Read Controller No. with AI Camera"
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-bold text-white bg-indigo-600 hover:bg-indigo-700 rounded-lg shadow-xs whitespace-nowrap cursor-pointer shrink-0 transition-colors"
                  >
                    <Camera className="w-3.5 h-3.5" />
                    <span>AI Camera</span>
                  </button>
                </div>
                <datalist id="factory-controller-serials">
                  {inStockControllers.map((s) => (
                    <option key={s.serialNo} value={s.serialNo}>
                      {s.modelName}
                    </option>
                  ))}
                </datalist>
                <div className="pt-1 border-t border-orange-200/80 space-y-1.5">
                  <div className="flex items-center justify-between text-[11px] font-bold text-orange-900">
                    <span>Available Controllers in Stock ({selectedModel.name})</span>
                    <span className="px-1.5 py-0.5 rounded bg-orange-100 text-orange-900 border border-orange-300 font-mono text-[10px]">
                      {inStockControllers.length} in stock
                    </span>
                  </div>
                  {inStockControllers.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto pr-1">
                      {inStockControllers.map((s) => (
                        <button
                          key={s.serialNo}
                          type="button"
                          onClick={() => setControllerNo(s.serialNo)}
                          className={`px-2 py-1 rounded-md font-mono text-[11px] font-bold border cursor-pointer transition-colors ${
                            cleanControllerUpper === s.serialNo
                              ? 'bg-orange-700 text-white border-orange-800 shadow-xs'
                              : 'bg-white text-orange-900 border-orange-300 hover:bg-orange-100'
                          }`}
                        >
                          {s.serialNo}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <p className="text-[11px] text-orange-800/80">
                      No controller serials currently in stock for {selectedModel.name}.
                    </p>
                  )}
                </div>
              </div>

              {/* Date & Notes */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 mb-1 flex items-center gap-1">
                    <Calendar className="w-3.5 h-3.5 text-slate-500" />
                    <span>Manufacturing Date</span>
                  </label>
                  <input
                    type="date"
                    max={todayISO}
                    value={toISODateString(mfgDate)}
                    onChange={(e) => {
                      const d = fromISODateString(e.target.value);
                      if (d && !isAfterTodayIST(d)) setMfgDate(d);
                    }}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white text-slate-900 font-mono font-semibold"
                  />
                </div>
                <div>
                  <label className="block font-bold text-slate-700 mb-1">Notes (Optional)</label>
                  <input
                    type="text"
                    placeholder="e.g. QC passed, assembly bay 1"
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white text-slate-900"
                  />
                </div>
              </div>

              {/* Impact Summary */}
              <div className="p-3 rounded-xl bg-slate-900 text-slate-100 space-y-2">
                <div className="text-[11px] font-bold text-amber-300 uppercase tracking-wider flex items-center gap-1.5">
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>Automatic Factory Stock Impact</span>
                </div>
                <div className="flex flex-wrap items-center gap-2 text-[11px]">
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 font-bold border border-emerald-500/30">
                    <PlusCircle className="w-3 h-3" /> +1 {selectedModel.name} ({colour || '—'})
                  </span>
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-rose-500/20 text-rose-300 font-bold border border-rose-500/30">
                    <MinusCircle className="w-3 h-3" /> -1 Chassis
                  </span>
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-rose-500/20 text-rose-300 font-bold border border-rose-500/30">
                    <MinusCircle className="w-3 h-3" /> -1 Motor
                  </span>
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-rose-500/20 text-rose-300 font-bold border border-rose-500/30">
                    <MinusCircle className="w-3 h-3" /> -1 Controller
                  </span>
                </div>
                <div className="p-2.5 rounded-lg bg-slate-800/90 border border-slate-700 space-y-1.5">
                  <div className="flex items-center justify-between gap-2 text-[11px] font-bold text-indigo-200">
                    <span className="inline-flex items-center gap-1.5">
                      <Link2 className="w-3.5 h-3.5 text-amber-300" />
                      <span>Grouped Vehicle Serials (Searchable by Chassis No.)</span>
                    </span>
                    <span className="font-mono text-[10px] text-slate-300">
                      ID: <strong className="text-white">{cleanChassisUpper || 'CHASSIS_NO'}</strong>
                    </span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-1.5 font-mono text-[11px]">
                    <div className="px-2 py-1 rounded bg-cyan-500/15 border border-cyan-400/30 text-cyan-200 truncate">
                      <span className="text-[9px] uppercase text-cyan-300/80 block font-sans font-bold">
                        Chassis No.
                      </span>
                      <strong className="text-white">{cleanChassisUpper || 'CHASSIS_NO'}</strong>
                    </div>
                    <div className="px-2 py-1 rounded bg-purple-500/15 border border-purple-400/30 text-purple-200 truncate">
                      <span className="text-[9px] uppercase text-purple-300/80 block font-sans font-bold">
                        Motor No.
                      </span>
                      <strong className="text-white">{cleanMotorUpper || 'MOTOR_NO'}</strong>
                    </div>
                    <div className="px-2 py-1 rounded bg-orange-500/15 border border-orange-400/30 text-orange-200 truncate">
                      <span className="text-[9px] uppercase text-orange-300/80 block font-sans font-bold">
                        Controller No.
                      </span>
                      <strong className="text-white">{cleanControllerUpper || 'CONTROLLER_NO'}</strong>
                    </div>
                  </div>
                  <p className="text-[10px] text-slate-400 leading-snug">
                    Chassis No., Motor No., and Controller No. are grouped together on this vehicle so searching by Chassis No. displays its linked Motor No. and Controller No.
                  </p>
                </div>
              </div>

              {/* Bottom Action Footer */}
              <div className="pt-2 border-t border-slate-200 flex items-center justify-end gap-2.5">
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => setIsFormOpen(false)}
                  className="px-4 py-2.5 text-xs font-bold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-xl cursor-pointer disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="inline-flex items-center justify-center gap-2 px-6 py-2.5 text-xs font-black text-white bg-emerald-600 hover:bg-emerald-700 rounded-xl shadow-md transition-colors cursor-pointer disabled:opacity-60"
                >
                  {submitting ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Manufacturing...</span>
                    </>
                  ) : (
                    <>
                      <CheckCircle2 className="w-4 h-4" />
                      <span>Manufacture</span>
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <AiSerialCameraModal
        isOpen={aiCameraTarget !== null}
        onClose={() => setAiCameraTarget(null)}
        onSerialsDetected={handleAiCameraDetected}
        category={aiCameraTarget || 'chassis'}
        modelHint={selectedModel.name}
      />
    </section>
  );
};
