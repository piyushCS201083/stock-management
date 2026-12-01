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
  apiExecuteVehicleManufacturing,
} from '../services/api';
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

  useEffect(() => {
    if (isFormOpen) {
      setFormError(null);
      setMfgDate(currentDate && !isAfterTodayIST(currentDate) ? currentDate : todayIST);
      if (vehicleColumns.length > 0 && !vehicleColumns.some((c) => c.id === modelId)) {
        const first = vehicleColumns[0];
        setModelId(first.id);
        const cols = getVehicleColoursForModel(first.id, first.name);
        setColour(cols[0] || 'Black');
        setIsCustomColour(false);
      }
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

  const inStockChassis = useMemo(
    () =>
      Object.values(chassisSerials).filter(
        (s) => (s.branchId || FACTORY_BRANCH_ID) === FACTORY_BRANCH_ID && s.status === 'in_stock'
      ),
    [chassisSerials]
  );

  const inStockMotors = useMemo(
    () =>
      Object.values(motorSerials).filter(
        (s) => (s.branchId || FACTORY_BRANCH_ID) === FACTORY_BRANCH_ID && s.status === 'in_stock'
      ),
    [motorSerials]
  );

  const inStockControllers = useMemo(
    () =>
      Object.values(controllerSerials).filter(
        (s) => (s.branchId || FACTORY_BRANCH_ID) === FACTORY_BRANCH_ID && s.status === 'in_stock'
      ),
    [controllerSerials]
  );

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
        <div className="p-3 sm:p-4 bg-white border-t border-slate-200">
          {manufacturingLogs.length === 0 ? (
            <div className="p-5 text-center text-xs text-slate-500 bg-slate-50 rounded-xl border border-slate-200">
              No manufactured vehicles logged yet. Click <strong>Start Manufacturing</strong> above to assemble your first vehicle.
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
                  {manufacturingLogs.slice(0, 50).map((log) => (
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
                            title="Inspect unified vehicle serial lifecycle"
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
                <input
                  type="text"
                  required
                  list="factory-chassis-serials"
                  placeholder="Enter or pick Chassis No. (e.g. CHS-VISTA-1001)"
                  value={chassisNo}
                  onChange={(e) => setChassisNo(e.target.value.toUpperCase())}
                  className="w-full px-3 py-2 border border-cyan-300 rounded-lg bg-white font-mono font-bold text-slate-900 uppercase focus:outline-none focus:ring-2 focus:ring-cyan-500"
                />
                <datalist id="factory-chassis-serials">
                  {inStockChassis.map((s) => (
                    <option key={s.serialNo} value={s.serialNo}>
                      {s.modelName}
                    </option>
                  ))}
                </datalist>
                {inStockChassis.length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {inStockChassis.slice(0, 6).map((s) => (
                      <button
                        key={s.serialNo}
                        type="button"
                        onClick={() => setChassisNo(s.serialNo)}
                        className={`px-2 py-0.5 rounded font-mono text-[10px] font-bold border cursor-pointer ${
                          cleanChassisUpper === s.serialNo
                            ? 'bg-cyan-700 text-white border-cyan-800'
                            : 'bg-white text-cyan-900 border-cyan-300 hover:bg-cyan-100'
                        }`}
                      >
                        {s.serialNo}
                      </button>
                    ))}
                  </div>
                )}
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
                <input
                  type="text"
                  required
                  list="factory-motor-serials"
                  placeholder="Enter or pick Motor No. (e.g. MTR-VISTA-2001)"
                  value={motorNo}
                  onChange={(e) => setMotorNo(e.target.value.toUpperCase())}
                  className="w-full px-3 py-2 border border-purple-300 rounded-lg bg-white font-mono font-bold text-slate-900 uppercase focus:outline-none focus:ring-2 focus:ring-purple-500"
                />
                <datalist id="factory-motor-serials">
                  {inStockMotors.map((s) => (
                    <option key={s.serialNo} value={s.serialNo}>
                      {s.modelName}
                    </option>
                  ))}
                </datalist>
                {inStockMotors.length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {inStockMotors.slice(0, 6).map((s) => (
                      <button
                        key={s.serialNo}
                        type="button"
                        onClick={() => setMotorNo(s.serialNo)}
                        className={`px-2 py-0.5 rounded font-mono text-[10px] font-bold border cursor-pointer ${
                          cleanMotorUpper === s.serialNo
                            ? 'bg-purple-700 text-white border-purple-800'
                            : 'bg-white text-purple-900 border-purple-300 hover:bg-purple-100'
                        }`}
                      >
                        {s.serialNo}
                      </button>
                    ))}
                  </div>
                )}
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
                <input
                  type="text"
                  required
                  list="factory-controller-serials"
                  placeholder="Enter or pick Controller No. (e.g. CTL-VISTA-3001)"
                  value={controllerNo}
                  onChange={(e) => setControllerNo(e.target.value.toUpperCase())}
                  className="w-full px-3 py-2 border border-orange-300 rounded-lg bg-white font-mono font-bold text-slate-900 uppercase focus:outline-none focus:ring-2 focus:ring-orange-500"
                />
                <datalist id="factory-controller-serials">
                  {inStockControllers.map((s) => (
                    <option key={s.serialNo} value={s.serialNo}>
                      {s.modelName}
                    </option>
                  ))}
                </datalist>
                {inStockControllers.length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {inStockControllers.slice(0, 6).map((s) => (
                      <button
                        key={s.serialNo}
                        type="button"
                        onClick={() => setControllerNo(s.serialNo)}
                        className={`px-2 py-0.5 rounded font-mono text-[10px] font-bold border cursor-pointer ${
                          cleanControllerUpper === s.serialNo
                            ? 'bg-orange-700 text-white border-orange-800'
                            : 'bg-white text-orange-900 border-orange-300 hover:bg-orange-100'
                        }`}
                      >
                        {s.serialNo}
                      </button>
                    ))}
                  </div>
                )}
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
              <div className="p-3 rounded-xl bg-slate-900 text-slate-100 space-y-1.5">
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
                <div className="text-[11px] text-slate-300 font-mono">
                  Unified Identity: <strong className="text-white">{cleanChassisUpper || 'CHASSIS_NO'}</strong>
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
    </section>
  );
};
