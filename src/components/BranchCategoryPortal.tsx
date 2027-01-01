import React from 'react';
import { toPng } from 'html-to-image';
import {
  ALL_FACTORY_CATEGORIES,
  ALL_STOCK_CATEGORIES,
  BRANCHES,
  BranchInfo,
  DEFAULT_BRANCH_ID,
  FACTORY_BRANCH_ID,
  StockCategoryId,
  BatteryColumn,
  BatterySerialItem,
  DayRecord,
  TeamMember,
  VEHICLE_COLOUR_TABLE_SECTIONS,
  getCategoryMeta,
  getSpecialModelLabel,
  LEAD_ACID_BATTERY_COL_ID,
  isLeadAcidBatteryColumn,
  isStandaloneBatteryColumn,
  normalizeVehicleColourName,
  parseBatteryRecordKey,
} from '../types/stock';
import { calculateRecordTotals, getBranchRecordSnapshotAsOfDate } from '../utils/storage';
import {
  addDaysToDateString,
  fromISODateString,
  getIndianCurrentTime,
  getIndianTodayDate,
  getIndianTodayISODate,
  isAfterTodayIST,
  toISODateString,
} from '../utils/date';
import { apiFetchDateReportPdf } from '../services/api';
import {
  DispatchResult,
  formatPhoneNumber,
  getWhatsAppUrl,
} from '../utils/whatsapp';
import {
  Building2,
  Warehouse,
  Truck,
  Wrench,
  BatteryCharging,
  Zap,
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  ChevronUp,
  Layers,
  MapPin,
  Phone,
  User,
  ShieldCheck,
  CheckCircle2,
  Boxes,
  Plus,
  Factory,
  Car,
  Shield,
  Cog,
  Cpu,
  X,
  Palette,
  Search,
  BarChart3,
  TrendingUp,
  TrendingDown,
  AlertCircle,
  MessageSquare,
  Camera,
  Download,
  Copy,
  Check,
  ExternalLink,
  Send,
  Users,
  Sparkles,
  Share2,
  ZoomIn,
  ZoomOut,
  Calendar,
  FileText,
  Loader2,
} from 'lucide-react';

export interface BranchStockOverviewItem {
  branchId: string;
  latestDate: string | null;
  batteriesStd: number;
  batteriesLeadAcid: number;
  batteriesRepair: number;
  batteriesService: number;
  batteries: number;
  chargers: number;
  vehicles: number;
  totalUnits: number;
}

export interface AllBranchesStockSummary {
  byBranch: Record<string, BranchStockOverviewItem>;
  combined: {
    batteriesStd: number;
    batteriesLeadAcid: number;
    batteriesRepair: number;
    batteriesService: number;
    batteries: number;
    chargers: number;
    vehicles: number;
    chassis: number;
    motors: number;
    controllers: number;
    totalUnits: number;
  };
}

interface DashboardDetailModalProps {
  isOpen: boolean;
  onClose: () => void;
  category: StockCategoryId;
  reportDate?: string;
  branches?: BranchInfo[];
  records?: Record<string, DayRecord>;
  chargerLedgers?: Record<string, DayRecord>;
  vehicleLedgers?: Record<string, DayRecord>;
  columns?: BatteryColumn[];
  chargerColumns?: BatteryColumn[];
  vehicleColumns?: BatteryColumn[];
}

const DashboardDetailModal: React.FC<DashboardDetailModalProps> = ({
  isOpen,
  onClose,
  category,
  reportDate,
  branches = BRANCHES,
  records = {},
  chargerLedgers = {},
  vehicleLedgers = {},
  columns = [],
  chargerColumns = [],
  vehicleColumns = [],
}) => {
  const isVehicle = category === 'vehicle';
  const isCharger = category === 'charger';
  const isSingleBranchScope = branches.length === 1;
  const scopedBranch = isSingleBranchScope ? branches[0] : null;
  const baseTitle = isVehicle
    ? 'Total Vehicles — Model & Colour-wise Stock'
    : isCharger
    ? 'Total Chargers — Model-wise Stock'
    : 'Total Batteries — Model-wise Stock';
  const title = scopedBranch ? `${scopedBranch.shortName} · ${baseTitle}` : baseTitle;

  const activeCols = isVehicle ? vehicleColumns : isCharger ? chargerColumns : columns;
  const activeLedgers = isVehicle ? vehicleLedgers : isCharger ? chargerLedgers : records;
  const effectiveReportDate = reportDate || getIndianTodayDate();

  React.useEffect(() => {
    if (!isOpen) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [isOpen, onClose]);

  const getLatestBranchRec = React.useCallback(
    (ledgerMap: Record<string, DayRecord>, branchId: string): DayRecord | null => {
      return getBranchRecordSnapshotAsOfDate(ledgerMap, branchId, effectiveReportDate, activeCols).record;
    },
    [effectiveReportDate, activeCols]
  );

  const modelClosingList = React.useMemo(() => {
    const map: Record<
      string,
      { id: string; name: string; stock: number; branchBreakdown: Record<string, number>; isSpecial?: boolean }
    > = {};
    const mainActiveCols =
      category === 'battery'
        ? activeCols.filter((c) => !isStandaloneBatteryColumn(c))
        : activeCols;

    mainActiveCols.forEach((col) => {
      map[col.id] = { id: col.id, name: col.name, stock: 0, branchBreakdown: {} };
    });
    map['repair'] = {
      id: 'repair',
      name: getSpecialModelLabel('repair', category, 'full'),
      stock: 0,
      branchBreakdown: {},
      isSpecial: true,
    };
    map['service'] = {
      id: 'service',
      name: getSpecialModelLabel('service', category, 'full'),
      stock: 0,
      branchBreakdown: {},
      isSpecial: true,
    };
    if (category === 'battery') {
      map[LEAD_ACID_BATTERY_COL_ID] = {
        id: LEAD_ACID_BATTERY_COL_ID,
        name: getSpecialModelLabel(LEAD_ACID_BATTERY_COL_ID, category, 'full'),
        stock: 0,
        branchBreakdown: {},
        isSpecial: true,
      };
    }

    branches.forEach((branch) => {
      const latestRec = getLatestBranchRec(activeLedgers, branch.id);
      if (!latestRec) return;

      const totals = calculateRecordTotals(latestRec, activeCols);
      mainActiveCols.forEach((col) => {
        const closing = Math.max(0, totals.closingStock[col.id] || 0);
        if (closing > 0) {
          map[col.id].stock += closing;
          map[col.id].branchBreakdown[branch.shortName] = closing;
        }
      });
      const repairClosing = Math.max(0, totals.repair.closing || 0);
      if (repairClosing > 0) {
        map['repair'].stock += repairClosing;
        map['repair'].branchBreakdown[branch.shortName] = repairClosing;
      }
      const serviceClosing = Math.max(0, totals.service.closing || 0);
      if (serviceClosing > 0) {
        map['service'].stock += serviceClosing;
        map['service'].branchBreakdown[branch.shortName] = serviceClosing;
      }
      if (category === 'battery') {
        const leadAcidClosing = Math.max(0, totals.leadAcid.closing || 0);
        if (leadAcidClosing > 0) {
          map[LEAD_ACID_BATTERY_COL_ID].stock += leadAcidClosing;
          map[LEAD_ACID_BATTERY_COL_ID].branchBreakdown[branch.shortName] = leadAcidClosing;
        }
      }
    });

    return Object.values(map);
  }, [activeCols, activeLedgers, branches, category, getLatestBranchRec]);

  const grandTotalUnits = React.useMemo(
    () => modelClosingList.reduce((sum, item) => sum + item.stock, 0),
    [modelClosingList]
  );

  const vehicleColourAgg = React.useMemo(() => {
    if (!isVehicle) return [];

    const sectionModelIds = new Set(VEHICLE_COLOUR_TABLE_SECTIONS.map((s) => s.modelId));
    const sections = [
      ...VEHICLE_COLOUR_TABLE_SECTIONS.map((sec) => {
        const colMeta = vehicleColumns.find((c) => c.id === sec.modelId);
        const displayName =
          sec.modelId === 'repair' || sec.modelId === 'service'
            ? getSpecialModelLabel(sec.modelId, 'vehicle', 'full')
            : colMeta?.name || sec.label.toUpperCase();
        return {
          modelId: sec.modelId,
          modelName: displayName,
          baseColours: sec.colours,
        };
      }),
      ...vehicleColumns
        .filter((c) => !sectionModelIds.has(c.id))
        .map((c) => ({
          modelId: c.id,
          modelName: c.name,
          baseColours: [] as string[],
        })),
    ];

    return sections.map((sec) => {
      const colourDataMap: Record<
        string,
        { name: string; closing: number; branchBreakdown: Record<string, number> }
      > = {};

      sec.baseColours.forEach((c) => {
        const norm = normalizeVehicleColourName(c);
        colourDataMap[norm] = { name: c, closing: 0, branchBreakdown: {} };
      });

      let modelTotalAcrossBranches = 0;

      branches.forEach((branch) => {
        const latestRec = getLatestBranchRec(vehicleLedgers, branch.id);
        if (!latestRec) return;

        const totals = calculateRecordTotals(latestRec, vehicleColumns);
        const branchModelTotal =
          sec.modelId === 'repair'
            ? Math.max(0, totals.repair.closing || 0)
            : sec.modelId === 'service'
            ? Math.max(0, totals.service.closing || 0)
            : Math.max(0, totals.closingStock[sec.modelId] || 0);
        modelTotalAcrossBranches += branchModelTotal;

        const modelLedger = latestRec.colourLedger?.[sec.modelId];
        if (modelLedger) {
          Object.entries(modelLedger).forEach(([cName, entry]) => {
            const norm = normalizeVehicleColourName(cName);
            const closing = Math.max(
              0,
              Number(entry.opening || 0) + Number(entry.in || 0) + Number(entry.out || 0)
            );
            if (!colourDataMap[norm]) {
              colourDataMap[norm] = { name: cName, closing: 0, branchBreakdown: {} };
            }
            if (closing > 0) {
              colourDataMap[norm].closing += closing;
              colourDataMap[norm].branchBreakdown[branch.shortName] =
                (colourDataMap[norm].branchBreakdown[branch.shortName] || 0) + closing;
            }
          });
        }
      });

      const coloursList = Object.values(colourDataMap);
      const colourSum = coloursList.reduce((s, c) => s + c.closing, 0);
      if (modelTotalAcrossBranches > colourSum) {
        coloursList.push({
          name: 'Unspecified Colour',
          closing: modelTotalAcrossBranches - colourSum,
          branchBreakdown: {},
        });
      }

      return {
        modelId: sec.modelId,
        modelName: sec.modelName,
        total: Math.max(modelTotalAcrossBranches, colourSum),
        colours: coloursList,
      };
    });
  }, [isVehicle, vehicleColumns, vehicleLedgers, branches, getLatestBranchRec]);

  if (!isOpen) return null;

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center p-3 bg-slate-900/60 backdrop-blur-xs animate-in fade-in duration-200"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="relative w-full max-w-4xl bg-white rounded-2xl shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[90vh]"
      >
        <div className="flex items-center justify-between px-6 py-4 bg-slate-900 text-white shrink-0">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-blue-600/30 rounded-lg border border-blue-400/30 text-blue-300">
              {isVehicle && <Car className="w-5 h-5 text-emerald-400" />}
              {isCharger && <Zap className="w-5 h-5 text-amber-400" />}
              {!isVehicle && !isCharger && <BatteryCharging className="w-5 h-5 text-blue-400" />}
            </div>
            <div>
              <h2 className="text-lg font-bold">{title}</h2>
              <p className="text-xs text-slate-300">
                {scopedBranch ? (
                  <>
                    Inventory in <strong className="text-white">{scopedBranch.name}</strong> only · Total:{' '}
                    <strong className="text-white">{grandTotalUnits}</strong> units
                  </>
                ) : (
                  <>
                    Combined inventory across {branches.length} active branch location
                    {branches.length === 1 ? '' : 's'} · Total:{' '}
                    <strong className="text-white">{grandTotalUnits}</strong> units
                  </>
                )}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close detailed stock breakdown"
            className="p-2 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6 overflow-y-auto space-y-6">
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-800 flex items-center gap-2">
                <Layers className="w-4 h-4 text-blue-600" />
                <span>Model-wise Stock Summary</span>
              </h3>
              <span className="text-xs font-mono font-bold text-slate-600">
                Total: {grandTotalUnits} units
              </span>
            </div>
            <div className="border border-slate-200 rounded-xl overflow-hidden shadow-2xs">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-100 text-slate-700 font-bold border-b border-slate-200">
                    <th className="py-3 px-4">Model / Category</th>
                    <th className="py-3 px-4">Branch Breakdown</th>
                    <th className="py-3 px-4 text-right">Closing Units</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {modelClosingList.map((item) => (
                    <tr
                      key={item.id}
                      className={`transition-colors ${
                        item.stock > 0 ? 'hover:bg-slate-50' : 'bg-slate-50/40 text-slate-400'
                      }`}
                    >
                      <td className="py-3 px-4 font-bold text-slate-900">
                        <span className={item.stock === 0 ? 'text-slate-500' : ''}>{item.name}</span>
                      </td>
                      <td className="py-3 px-4 text-slate-600">
                        {Object.keys(item.branchBreakdown).length > 0 ? (
                          <div className="flex flex-wrap gap-1.5">
                            {Object.entries(item.branchBreakdown).map(([bName, cnt]) => (
                              <span
                                key={bName}
                                className="px-2 py-0.5 rounded bg-slate-100 text-slate-800 text-[11px] font-medium border border-slate-200"
                              >
                                {bName}: <strong>{cnt}</strong>
                              </span>
                            ))}
                          </div>
                        ) : (
                          <span className="text-[11px] text-slate-400 italic">No stock in branches</span>
                        )}
                      </td>
                      <td
                        className={`py-3 px-4 text-right font-extrabold text-sm font-mono tabular-nums ${
                          item.stock > 0 ? 'text-blue-900' : 'text-slate-400'
                        }`}
                      >
                        {item.stock}
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr className="bg-slate-900 text-white font-bold border-t-2 border-slate-700">
                    <td className="py-3 px-4" colSpan={2}>
                      Total {isVehicle ? 'Vehicles' : isCharger ? 'Chargers' : 'Batteries'} Closing Stock
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-base">
                      {grandTotalUnits}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>

          {isVehicle && vehicleColourAgg.length > 0 && (
            <div className="space-y-4 pt-4 border-t border-slate-200">
              <h3 className="text-sm font-bold text-slate-800 flex items-center gap-2">
                <Palette className="w-4 h-4 text-indigo-600" />
                <span>Vehicle Model &amp; Colour-wise Stock Breakdown</span>
              </h3>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {vehicleColourAgg.map((sec) => (
                  <div
                    key={sec.modelId}
                    className="p-4 rounded-xl border border-slate-200 bg-slate-50/50 space-y-2.5"
                  >
                    <div className="flex items-center justify-between border-b border-slate-200 pb-2">
                      <h4 className="font-bold text-slate-900 text-sm">{sec.modelName}</h4>
                      <span className="text-xs font-bold px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-200 font-mono tabular-nums">
                        Total: {sec.total}
                      </span>
                    </div>
                    {sec.colours.length > 0 ? (
                      <div className="space-y-1.5">
                        {sec.colours.map((col) => (
                          <div
                            key={col.name}
                            className={`flex items-center justify-between gap-2 px-3 py-2 rounded-lg border text-xs ${
                              col.closing > 0
                                ? 'bg-white border-slate-200'
                                : 'bg-white/60 border-slate-100 text-slate-400'
                            }`}
                          >
                            <div className="min-w-0">
                              <div className="flex items-center gap-2">
                                <span
                                  className={`w-2 h-2 rounded-full shrink-0 ${
                                    col.closing > 0 ? 'bg-indigo-600' : 'bg-slate-300'
                                  }`}
                                ></span>
                                <span
                                  className={`font-semibold ${
                                    col.closing > 0 ? 'text-slate-800' : 'text-slate-400'
                                  }`}
                                >
                                  {col.name}
                                </span>
                              </div>
                              {Object.keys(col.branchBreakdown).length > 0 && (
                                <div className="mt-1 ml-4 flex flex-wrap gap-1">
                                  {Object.entries(col.branchBreakdown).map(([bName, cnt]) => (
                                    <span
                                      key={bName}
                                      className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 text-[10px] font-medium"
                                    >
                                      {bName}: {cnt}
                                    </span>
                                  ))}
                                </div>
                              )}
                            </div>
                            <strong
                              className={`text-sm font-extrabold font-mono tabular-nums shrink-0 ${
                                col.closing > 0 ? 'text-blue-900' : 'text-slate-400'
                              }`}
                            >
                              {col.closing} units
                            </strong>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div className="text-xs text-slate-400 italic py-2">
                        No colour entries recorded yet
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="flex items-center justify-end px-6 py-3 bg-slate-50 border-t border-slate-200 shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="px-5 py-2 bg-slate-900 text-white font-semibold rounded-lg hover:bg-slate-800 transition-colors text-xs cursor-pointer"
          >
            Close Breakdown
          </button>
        </div>
      </div>
    </div>
  );
};

interface PortalWhatsAppModalProps {
  isOpen: boolean;
  onClose: () => void;
  title: string;
  subtitle: string;
  initialMode?: 'snapshot' | 'pdf';
  reportDate: string;
  pdfScope: 'combined' | 'branch';
  pdfBranchId?: string;
  pdfCategories: StockCategoryId[];
  initialMessage: string;
  pdfCoverMessage: string;
  downloadFilename: string;
  teamMembers: TeamMember[];
  captureNodeRef: React.RefObject<HTMLElement | null>;
}

const PortalWhatsAppModal: React.FC<PortalWhatsAppModalProps> = ({
  isOpen,
  onClose,
  title,
  subtitle,
  initialMode = 'snapshot',
  reportDate,
  pdfScope,
  pdfBranchId,
  pdfCategories,
  initialMessage,
  pdfCoverMessage,
  downloadFilename,
  teamMembers,
  captureNodeRef,
}) => {
  const [activeTab, setActiveTab] = React.useState<'snapshot' | 'pdf'>(initialMode);
  const [messageText, setMessageText] = React.useState(initialMessage);
  const [pdfMessageText, setPdfMessageText] = React.useState(pdfCoverMessage);
  const [copiedText, setCopiedText] = React.useState(false);
  const [copiedImage, setCopiedImage] = React.useState(false);
  const [photoDataUrl, setPhotoDataUrl] = React.useState<string | null>(null);
  const [isGeneratingPhoto, setIsGeneratingPhoto] = React.useState(false);
  const [pdfBlob, setPdfBlob] = React.useState<Blob | null>(null);
  const [pdfFileName, setPdfFileName] = React.useState<string>(
    downloadFilename.replace(/\.png$/i, '.pdf')
  );
  const [isGeneratingPdf, setIsGeneratingPdf] = React.useState(false);
  const [pdfError, setPdfError] = React.useState<string | null>(null);
  const [pdfActionNote, setPdfActionNote] = React.useState<string | null>(null);
  const [selectedMemberIds, setSelectedMemberIds] = React.useState<string[]>([]);
  const [dispatchLogs, setDispatchLogs] = React.useState<DispatchResult[]>([]);
  const [previewZoom, setPreviewZoom] = React.useState<'fit' | 'full'>('fit');
  const [customPhone, setCustomPhone] = React.useState('');

  const captureReportPhoto = React.useCallback(async () => {
    const node = captureNodeRef.current;
    if (!node) return;
    setIsGeneratingPhoto(true);
    try {
      const fullWidth = Math.max(node.scrollWidth, node.offsetWidth, 820);
      const fullHeight = Math.max(node.scrollHeight, node.offsetHeight);
      const dataUrl = await toPng(node, {
        cacheBust: true,
        pixelRatio: 2,
        skipFonts: true,
        width: fullWidth,
        height: fullHeight,
        filter: (domNode) => {
          if (domNode instanceof HTMLElement && domNode.dataset?.noSnapshot === 'true') {
            return false;
          }
          return true;
        },
        style: {
          width: `${fullWidth}px`,
          minWidth: `${fullWidth}px`,
          maxWidth: 'none',
          overflow: 'visible',
          transform: 'none',
        },
        backgroundColor: '#ffffff',
      });
      setPhotoDataUrl(dataUrl);
    } catch (err) {
      console.error('Failed to capture portal report photo', err);
    } finally {
      setIsGeneratingPhoto(false);
    }
  }, [captureNodeRef]);

  const generatePdfReport = React.useCallback(async () => {
    setIsGeneratingPdf(true);
    setPdfError(null);
    setPdfActionNote(null);
    try {
      const res = await apiFetchDateReportPdf({
        date: reportDate,
        scope: pdfScope,
        branchId: pdfBranchId,
        categories: pdfCategories,
      });
      if (!res.success || !res.blob) {
        setPdfError(res.error || 'Could not generate PDF report.');
        setPdfBlob(null);
        return;
      }
      setPdfBlob(res.blob);
      setPdfFileName(res.fileName || downloadFilename.replace(/\.png$/i, '.pdf'));
    } catch (err: any) {
      setPdfError(err?.message || 'Could not generate PDF report.');
      setPdfBlob(null);
    } finally {
      setIsGeneratingPdf(false);
    }
  }, [reportDate, pdfScope, pdfBranchId, pdfCategories, downloadFilename]);

  React.useEffect(() => {
    if (isOpen) {
      setActiveTab(initialMode);
      setMessageText(initialMessage);
      setPdfMessageText(pdfCoverMessage);
      setPdfBlob(null);
      setPdfError(null);
      setPdfActionNote(null);
      setSelectedMemberIds(teamMembers.filter((m) => m.active).map((m) => m.id));
      captureReportPhoto();
      if (initialMode === 'pdf') {
        generatePdfReport();
      }
    }
  }, [
    isOpen,
    initialMode,
    initialMessage,
    pdfCoverMessage,
    teamMembers,
    captureReportPhoto,
    generatePdfReport,
  ]);

  React.useEffect(() => {
    if (isOpen && activeTab === 'pdf' && !pdfBlob && !isGeneratingPdf && !pdfError) {
      generatePdfReport();
    }
  }, [isOpen, activeTab, pdfBlob, isGeneratingPdf, pdfError, generatePdfReport]);

  React.useEffect(() => {
    if (!isOpen) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [isOpen, onClose]);

  const activeMessageText = activeTab === 'pdf' ? pdfMessageText : messageText;
  const setActiveMessageText = activeTab === 'pdf' ? setPdfMessageText : setMessageText;

  const handleCopyText = async () => {
    try {
      await navigator.clipboard.writeText(activeMessageText);
      setCopiedText(true);
      setTimeout(() => setCopiedText(false), 2500);
    } catch (e) {
      console.error('Failed to copy report text', e);
    }
  };

  const handleDownloadPhoto = () => {
    if (!photoDataUrl) return;
    const a = document.createElement('a');
    a.href = photoDataUrl;
    a.download = downloadFilename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  const triggerDownloadPdfBlob = React.useCallback((blob: Blob, name: string) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }, []);

  const handleDownloadPdf = () => {
    if (!pdfBlob) return;
    triggerDownloadPdfBlob(pdfBlob, pdfFileName);
    setPdfActionNote(`Downloaded "${pdfFileName}". Attach it in WhatsApp along with your message.`);
  };

  const handleSharePdfToWhatsApp = async () => {
    if (!pdfBlob) return;
    setPdfActionNote(null);
    const pdfFile = new File([pdfBlob], pdfFileName, { type: 'application/pdf' });
    if (
      typeof navigator !== 'undefined' &&
      'share' in navigator &&
      navigator.canShare &&
      navigator.canShare({ files: [pdfFile] })
    ) {
      try {
        await navigator.share({
          title: `${title} (${reportDate})`,
          text: pdfMessageText,
          files: [pdfFile],
        });
        setPdfActionNote('PDF report shared successfully via device share sheet.');
        return;
      } catch (err: any) {
        if (err?.name === 'AbortError') return;
      }
    }
    triggerDownloadPdfBlob(pdfBlob, pdfFileName);
    setPdfActionNote(
      `PDF downloaded (${pdfFileName}). Direct file attachment from browser is unavailable on this desktop browser — use any Chat / Send on WhatsApp button below and attach the downloaded PDF.`
    );
  };

  const handleCopyPhoto = async () => {
    if (!photoDataUrl) return;
    try {
      const res = await fetch(photoDataUrl);
      const blob = await res.blob();
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      setCopiedImage(true);
      setTimeout(() => setCopiedImage(false), 2500);
    } catch (e) {
      console.error('Failed to copy report image', e);
      handleDownloadPhoto();
    }
  };

  const handleNativeShare = async () => {
    if (!photoDataUrl || !navigator.share) return;
    try {
      const res = await fetch(photoDataUrl);
      const blob = await res.blob();
      const file = new File([blob], downloadFilename, { type: 'image/png' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({
          title,
          text: messageText,
          files: [file],
        });
      } else {
        await navigator.share({
          title,
          text: messageText,
        });
      }
    } catch (e) {
      console.warn('Native share dismissed or unavailable', e);
    }
  };

  const toggleSelectMember = (id: string) => {
    setSelectedMemberIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const selectAllMembers = () => {
    if (selectedMemberIds.length === teamMembers.length) {
      setSelectedMemberIds([]);
    } else {
      setSelectedMemberIds(teamMembers.map((m) => m.id));
    }
  };

  const logDispatch = (memberId: string, memberName: string, phone: string) => {
    setDispatchLogs((prev) => [
      {
        memberId,
        memberName,
        phone,
        timestamp: new Date().toLocaleTimeString(),
        status: 'sent',
      },
      ...prev,
    ]);
  };

  const ensurePdfDownloadedOnWhatsAppOpen = () => {
    if (activeTab === 'pdf' && pdfBlob) {
      triggerDownloadPdfBlob(pdfBlob, pdfFileName);
      setPdfActionNote(
        `Downloaded "${pdfFileName}" so you can attach it directly in the opened WhatsApp chat.`
      );
    }
  };

  const handleSendToAllSelected = () => {
    const selected = teamMembers.filter((m) => selectedMemberIds.includes(m.id));
    if (selected.length === 0) return;

    ensurePdfDownloadedOnWhatsAppOpen();

    selected.forEach((member, index) => {
      setTimeout(() => {
        const url = getWhatsAppUrl(member.phone, activeMessageText);
        window.open(url, '_blank', 'noopener,noreferrer');
      }, index * 800);
    });

    const newLogs: DispatchResult[] = selected.map((m) => ({
      memberId: m.id,
      memberName: m.name,
      phone: m.phone,
      timestamp: new Date().toLocaleTimeString(),
      status: 'sent',
    }));
    setDispatchLogs((prev) => [...newLogs, ...prev]);
  };

  const cleanCustomDigits = customPhone.replace(/\D/g, '');

  if (!isOpen) return null;

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-slate-950/70 backdrop-blur-xs overflow-y-auto"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="bg-white rounded-2xl shadow-2xl border-2 border-slate-300 w-full max-w-4xl flex flex-col overflow-y-auto overscroll-contain my-auto ring-1 ring-slate-900/10"
        style={{ maxHeight: 'min(90vh, calc(100% - 2rem))' }}
      >
        <div className="sticky top-0 z-20 flex items-center justify-between px-6 py-4 bg-emerald-600 text-white shrink-0 rounded-t-2xl">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-lg bg-white/20 flex items-center justify-center shadow-xs shrink-0">
              {activeTab === 'pdf' ? (
                <FileText className="w-6 h-6 text-white" />
              ) : (
                <MessageSquare className="w-6 h-6 text-white" />
              )}
            </div>
            <div>
              <h2 className="text-base sm:text-lg font-bold">{title}</h2>
              <p className="text-xs text-emerald-100">
                Report Date: {reportDate} · {subtitle}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close WhatsApp dispatch modal"
            className="p-1 rounded-lg text-emerald-100 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-5 sm:p-6 space-y-5 flex-1">
          {/* Format Switcher: Snapshot (Qty Only) vs PDF Report (Qty + All Serials) */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 p-1.5 bg-slate-100 border border-slate-200 rounded-xl">
            <button
              type="button"
              onClick={() => setActiveTab('snapshot')}
              className={`flex items-center justify-center gap-2 px-3 py-2.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                activeTab === 'snapshot'
                  ? 'bg-white text-emerald-800 shadow-xs border border-emerald-300'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Camera className="w-4 h-4 shrink-0" />
              <span>Snapshot + Qty Message (Quantity Only)</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('pdf')}
              className={`flex items-center justify-center gap-2 px-3 py-2.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                activeTab === 'pdf'
                  ? 'bg-white text-indigo-800 shadow-xs border border-indigo-300'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <FileText className="w-4 h-4 shrink-0" />
              <span>PDF Report (Quantities + All Serials)</span>
            </button>
          </div>

          {activeTab === 'snapshot' ? (
            <>
              <div className="bg-emerald-50 border border-emerald-200 rounded-lg p-4 flex flex-col md:flex-row md:items-center justify-between gap-4">
                <div>
                  <div className="flex items-center gap-2 text-emerald-800 font-semibold text-sm">
                    <Sparkles className="w-4 h-4 text-emerald-600" />
                    <span>Quantity-Focused Snapshot Ready ({reportDate})</span>
                  </div>
                  <p className="text-xs text-emerald-700 mt-0.5">
                    Copy the quantity-only summary or snapshot image, or share directly to WhatsApp.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={handleCopyText}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-emerald-800 bg-white border border-emerald-300 rounded-lg hover:bg-emerald-50 transition-colors cursor-pointer"
                  >
                    {copiedText ? (
                      <Check className="w-3.5 h-3.5 text-emerald-600" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    <span>{copiedText ? 'Copied Message!' : 'Copy Qty Message'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleCopyPhoto}
                    disabled={!photoDataUrl || isGeneratingPhoto}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-emerald-600 rounded-lg hover:bg-emerald-700 transition-colors disabled:opacity-50 cursor-pointer shadow-xs"
                  >
                    {copiedImage ? <Check className="w-3.5 h-3.5" /> : <Camera className="w-3.5 h-3.5" />}
                    <span>{copiedImage ? 'Copied Photo!' : 'Copy Snapshot'}</span>
                  </button>

                  {typeof navigator !== 'undefined' && 'share' in navigator && (
                    <button
                      type="button"
                      onClick={handleNativeShare}
                      disabled={!photoDataUrl}
                      className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors cursor-pointer disabled:opacity-50"
                    >
                      <Share2 className="w-3.5 h-3.5 text-slate-600" />
                      <span>Share</span>
                    </button>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                <div className="flex flex-col space-y-2">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="text-xs font-bold text-slate-700 uppercase tracking-wider flex items-center gap-1.5">
                      <Camera className="w-3.5 h-3.5 text-blue-600" />
                      <span>Quantity Snapshot Photo</span>
                    </span>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => setPreviewZoom((prev) => (prev === 'full' ? 'fit' : 'full'))}
                        className="inline-flex items-center gap-1 text-[11px] text-slate-700 bg-white border border-slate-300 px-2 py-0.5 rounded hover:bg-slate-100 font-medium cursor-pointer"
                      >
                        {previewZoom === 'full' ? (
                          <ZoomOut className="w-3 h-3 text-slate-600" />
                        ) : (
                          <ZoomIn className="w-3 h-3 text-slate-600" />
                        )}
                        <span>{previewZoom === 'full' ? 'Fit' : '100% Zoom'}</span>
                      </button>
                      <button
                        type="button"
                        onClick={captureReportPhoto}
                        disabled={isGeneratingPhoto}
                        className="text-[11px] text-blue-600 hover:text-blue-800 font-medium underline cursor-pointer"
                      >
                        {isGeneratingPhoto ? 'Refreshing...' : 'Re-capture'}
                      </button>
                      <span className="text-slate-300">·</span>
                      <button
                        type="button"
                        onClick={handleDownloadPhoto}
                        disabled={!photoDataUrl}
                        className="inline-flex items-center gap-1 text-[11px] text-slate-600 hover:text-slate-900 font-medium cursor-pointer disabled:opacity-50"
                      >
                        <Download className="w-3 h-3" />
                        <span>Download PNG</span>
                      </button>
                    </div>
                  </div>

                  <div className="relative border border-slate-300 bg-slate-50 rounded-lg overflow-hidden flex flex-col min-h-[240px] max-h-[340px]">
                    {isGeneratingPhoto ? (
                      <div className="flex flex-col items-center justify-center flex-1 gap-2 p-6 text-slate-500">
                        <div className="w-6 h-6 border-2 border-emerald-500 border-t-transparent rounded-full animate-spin"></div>
                        <span className="text-xs">Capturing snapshot for {reportDate}...</span>
                      </div>
                    ) : photoDataUrl ? (
                      <div className="w-full h-full p-2.5 overflow-x-auto overflow-y-auto bg-slate-100 flex flex-col items-start justify-start border border-slate-200 rounded">
                        <img
                          src={photoDataUrl}
                          alt={title}
                          className={`transition-all duration-150 block shadow-sm border border-slate-300 bg-white rounded ${
                            previewZoom === 'full'
                              ? 'min-w-[780px] w-full max-w-none h-auto object-contain cursor-zoom-out'
                              : 'w-full max-w-full h-auto object-contain cursor-zoom-in'
                          }`}
                          onClick={() => setPreviewZoom((prev) => (prev === 'full' ? 'fit' : 'full'))}
                        />
                      </div>
                    ) : (
                      <div className="p-6 text-xs text-slate-400 text-center flex-1 flex items-center justify-center">
                        Snapshot pending capture. Click Re-capture above.
                      </div>
                    )}
                  </div>
                </div>

                <div className="flex flex-col space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-slate-700 uppercase tracking-wider flex items-center gap-1.5">
                      <MessageSquare className="w-3.5 h-3.5 text-emerald-600" />
                      <span>Quantity-Focused WhatsApp Message</span>
                    </span>
                    <span className="text-[11px] text-slate-400 font-mono">
                      {messageText.length} characters
                    </span>
                  </div>

                  <textarea
                    value={messageText}
                    onChange={(e) => setMessageText(e.target.value)}
                    rows={11}
                    className="w-full p-3 font-mono text-xs text-slate-800 bg-[#e7f5e8]/40 border border-emerald-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-500/30 resize-none leading-relaxed"
                    placeholder="Quantity-only WhatsApp report preview..."
                  />
                  <p className="text-[11px] text-slate-500">
                    Strictly quantity-focused (no serial numbers). Adjust freely before sending.
                  </p>
                </div>
              </div>
            </>
          ) : (
            <>
              <div className="bg-indigo-50 border border-indigo-200 rounded-xl p-4 space-y-3">
                <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2 text-indigo-950 font-extrabold text-sm">
                      <FileText className="w-4 h-4 text-indigo-600 shrink-0" />
                      <span>Full Date PDF Report ({reportDate}) — Qty + All Serials</span>
                    </div>
                    <p className="text-xs text-indigo-800">
                      Includes opening/inward/outward/closing quantities, colour breakdowns, movements on{' '}
                      <strong>{reportDate}</strong>, and all serial numbers present in stock.
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={generatePdfReport}
                      disabled={isGeneratingPdf}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold text-indigo-800 bg-white border border-indigo-300 rounded-lg hover:bg-indigo-100 transition-colors cursor-pointer disabled:opacity-50"
                    >
                      {isGeneratingPdf ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <FileText className="w-3.5 h-3.5" />
                      )}
                      <span>{isGeneratingPdf ? 'Building PDF...' : 'Re-generate PDF'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={handleDownloadPdf}
                      disabled={!pdfBlob || isGeneratingPdf}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors cursor-pointer disabled:opacity-50"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>Download PDF</span>
                    </button>

                    <button
                      type="button"
                      onClick={handleSharePdfToWhatsApp}
                      disabled={!pdfBlob || isGeneratingPdf}
                      className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-extrabold text-white bg-indigo-600 hover:bg-indigo-700 rounded-lg transition-colors shadow-xs cursor-pointer disabled:opacity-50"
                    >
                      <Share2 className="w-3.5 h-3.5" />
                      <span>Share PDF to WhatsApp</span>
                    </button>
                  </div>
                </div>

                {isGeneratingPdf && (
                  <div className="flex items-center gap-2 px-3 py-2 bg-white border border-indigo-200 rounded-lg text-xs text-indigo-800">
                    <Loader2 className="w-4 h-4 animate-spin text-indigo-600 shrink-0" />
                    <span>Preparing PDF report with all serial numbers for {reportDate}...</span>
                  </div>
                )}

                {pdfError && (
                  <div className="flex items-center gap-2 px-3 py-2 bg-rose-50 border border-rose-200 rounded-lg text-xs text-rose-800 font-medium">
                    <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
                    <span>{pdfError}</span>
                  </div>
                )}

                {!isGeneratingPdf && pdfBlob && (
                  <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-white border border-emerald-200 rounded-lg text-xs">
                    <div className="flex items-center gap-2 text-emerald-800 font-bold">
                      <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                      <span className="font-mono">{pdfFileName}</span>
                    </div>
                    <span className="text-[11px] font-mono text-slate-500">
                      {(pdfBlob.size / 1024).toFixed(1)} KB · Ready to Share / Attach
                    </span>
                  </div>
                )}

                {pdfActionNote && (
                  <div className="px-3 py-2 bg-emerald-50 border border-emerald-300 rounded-lg text-xs text-emerald-900 font-medium">
                    {pdfActionNote}
                  </div>
                )}
              </div>

              <div className="flex flex-col space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-700 uppercase tracking-wider flex items-center gap-1.5">
                    <MessageSquare className="w-3.5 h-3.5 text-emerald-600" />
                    <span>PDF WhatsApp Cover Message</span>
                  </span>
                  <button
                    type="button"
                    onClick={handleCopyText}
                    className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-700 hover:text-emerald-900 cursor-pointer"
                  >
                    {copiedText ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                    <span>{copiedText ? 'Copied!' : 'Copy Text'}</span>
                  </button>
                </div>
                <textarea
                  value={pdfMessageText}
                  onChange={(e) => setPdfMessageText(e.target.value)}
                  rows={6}
                  className="w-full p-3 font-mono text-xs text-slate-800 bg-[#e7f5e8]/40 border border-emerald-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-500/30 resize-none leading-relaxed"
                />
                <p className="text-[11px] text-slate-500">
                  Clicking Chat / Send on WhatsApp below automatically downloads the PDF so you can attach it immediately, or tap &quot;Share PDF to WhatsApp&quot; above on mobile.
                </p>
              </div>
            </>
          )}

          <div className="space-y-3 pt-2 border-t border-slate-200">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Users className="w-4 h-4 text-slate-700" />
                <h3 className="text-sm font-bold text-slate-900">Select Relevant Team Members</h3>
                <span className="text-xs text-slate-500">
                  ({selectedMemberIds.length} of {teamMembers.length} selected)
                </span>
              </div>

              {teamMembers.length > 0 && (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={selectAllMembers}
                    className="text-xs font-medium text-emerald-700 hover:text-emerald-800 underline cursor-pointer"
                  >
                    {selectedMemberIds.length === teamMembers.length ? 'Deselect All' : 'Select All'}
                  </button>
                  <button
                    type="button"
                    onClick={handleSendToAllSelected}
                    disabled={selectedMemberIds.length === 0}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg transition-colors disabled:opacity-50 shadow-xs cursor-pointer"
                  >
                    <Send className="w-3.5 h-3.5" />
                    <span>Send to All Selected</span>
                  </button>
                </div>
              )}
            </div>

            {teamMembers.length > 0 ? (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                {teamMembers.map((member) => {
                  const isSelected = selectedMemberIds.includes(member.id);
                  return (
                    <div
                      key={member.id}
                      className={`flex items-center justify-between p-3 rounded-lg border transition-all ${
                        isSelected
                          ? 'border-emerald-300 bg-emerald-50/50 shadow-2xs'
                          : 'border-slate-200 bg-white hover:border-slate-300'
                      }`}
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={() => toggleSelectMember(member.id)}
                          className="w-4 h-4 text-emerald-600 rounded border-slate-300 focus:ring-emerald-500 cursor-pointer shrink-0"
                        />
                        <div className="min-w-0">
                          <div className="text-xs font-bold text-slate-900 truncate">{member.name}</div>
                          <div className="text-[11px] text-slate-500 flex items-center gap-1 truncate">
                            <span>{member.role}</span>
                            <span>·</span>
                            <span className="font-mono text-slate-600">
                              {formatPhoneNumber(member.phone)}
                            </span>
                          </div>
                        </div>
                      </div>

                      <a
                        href={getWhatsAppUrl(member.phone, activeMessageText)}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={() => {
                          ensurePdfDownloadedOnWhatsAppOpen();
                          logDispatch(member.id, member.name, member.phone);
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-emerald-700 bg-emerald-100/70 hover:bg-emerald-200/80 rounded transition-colors shrink-0 cursor-pointer"
                        title="Open WhatsApp chat with report prefilled"
                      >
                        <ExternalLink className="w-3 h-3" />
                        <span>Chat</span>
                      </a>
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="text-xs text-slate-500 bg-slate-50 border border-slate-200 rounded-lg p-3">
                No team members saved yet. Enter a WhatsApp number below or copy the report to share.
              </p>
            )}

            <div className="flex flex-col sm:flex-row sm:items-center gap-2 pt-1">
              <div className="relative flex-1">
                <Phone className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="tel"
                  value={customPhone}
                  onChange={(e) => setCustomPhone(e.target.value)}
                  placeholder="Or enter a 10-digit WhatsApp number to send directly..."
                  className="w-full pl-8 pr-3 py-2 text-xs font-mono border border-slate-300 rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-500/30"
                />
              </div>
              {cleanCustomDigits.length >= 10 ? (
                <a
                  href={getWhatsAppUrl(customPhone, activeMessageText)}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={() => {
                    ensurePdfDownloadedOnWhatsAppOpen();
                    logDispatch('custom', 'Direct Number', customPhone);
                  }}
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-bold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg transition-colors shrink-0 cursor-pointer"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>Send on WhatsApp</span>
                </a>
              ) : (
                <button
                  type="button"
                  disabled
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-bold text-white bg-emerald-600 rounded-lg opacity-50 shrink-0"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>Send on WhatsApp</span>
                </button>
              )}
            </div>
          </div>

          {dispatchLogs.length > 0 && (
            <div className="space-y-2">
              <span className="text-xs font-bold text-slate-600 uppercase tracking-wider">
                Recent Dispatch Confirmations
              </span>
              <div className="space-y-1.5 max-h-28 overflow-y-auto">
                {dispatchLogs.map((log, idx) => (
                  <div
                    key={idx}
                    className="flex items-center justify-between p-2 rounded bg-slate-50 border border-slate-200 text-xs text-slate-700"
                  >
                    <div className="flex items-center gap-2">
                      <span className="w-2 h-2 rounded-full bg-emerald-500"></span>
                      <span className="font-medium text-slate-900">{log.memberName}</span>
                      <span className="text-slate-400 font-mono">({log.phone})</span>
                    </div>
                    <span className="text-slate-500 text-[11px] font-mono">{log.timestamp}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="flex items-center justify-between px-6 py-3.5 bg-slate-100 border-t-2 border-slate-200 shrink-0 rounded-b-2xl">
          <div className="text-xs text-slate-500 flex items-center gap-1.5">
            <Check className="w-4 h-4 text-emerald-600" />
            <span>Live closing inventory report ready</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-100 rounded-lg transition-colors cursor-pointer"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
};

interface BranchCategoryPortalProps {
  currentBranchId: string;
  currentCategoryId: StockCategoryId;
  allowedBranchIds?: string[];
  allowedCategories?: StockCategoryId[];
  pendingTransfersByBranch?: Record<string, number>;
  pendingTransfersByBranchAndCategory?: Record<string, Partial<Record<StockCategoryId, number>>>;
  onSelectBranch?: (branchId: string) => void;
  onSelectBranchAndCategory: (branchId: string, categoryId: StockCategoryId) => void;
  onClose?: () => void;
  isModal?: boolean;
  isMasterView?: boolean;
  stockSummary?: AllBranchesStockSummary;
  columns?: BatteryColumn[];
  chargerColumns?: BatteryColumn[];
  vehicleColumns?: BatteryColumn[];
  chassisColumns?: BatteryColumn[];
  motorColumns?: BatteryColumn[];
  controllerColumns?: BatteryColumn[];
  records?: Record<string, DayRecord>;
  chargerLedgers?: Record<string, DayRecord>;
  vehicleLedgers?: Record<string, DayRecord>;
  chassisLedgers?: Record<string, DayRecord>;
  motorLedgers?: Record<string, DayRecord>;
  controllerLedgers?: Record<string, DayRecord>;
  serials?: Record<string, BatterySerialItem>;
  chargerSerials?: Record<string, BatterySerialItem>;
  vehicleSerials?: Record<string, BatterySerialItem>;
  chassisSerials?: Record<string, BatterySerialItem>;
  motorSerials?: Record<string, BatterySerialItem>;
  controllerSerials?: Record<string, BatterySerialItem>;
  teamMembers?: TeamMember[];
}

export const BranchCategoryPortal: React.FC<BranchCategoryPortalProps> = ({
  currentBranchId,
  currentCategoryId,
  allowedBranchIds,
  allowedCategories,
  pendingTransfersByBranch = {},
  pendingTransfersByBranchAndCategory = {},
  onSelectBranch,
  onSelectBranchAndCategory,
  onClose,
  isModal = false,
  isMasterView = false,
  stockSummary,
  columns = [],
  chargerColumns = [],
  vehicleColumns = [],
  chassisColumns = [],
  motorColumns = [],
  controllerColumns = [],
  records = {},
  chargerLedgers = {},
  vehicleLedgers = {},
  chassisLedgers = {},
  motorLedgers = {},
  controllerLedgers = {},
  serials = {},
  chargerSerials = {},
  vehicleSerials = {},
  chassisSerials = {},
  motorSerials = {},
  controllerSerials = {},
  teamMembers = [],
}) => {
  const [selectedDetailCategory, setSelectedDetailCategory] = React.useState<StockCategoryId | null>(null);
  const [serialSearchQuery, setSerialSearchQuery] = React.useState<string>('');
  const [branchSerialSearchQuery, setBranchSerialSearchQuery] = React.useState<string>('');
  const [insightFilter, setInsightFilter] = React.useState<'all' | 'battery' | 'charger' | 'vehicle'>('all');
  const [isItemInsightsExpanded, setIsItemInsightsExpanded] = React.useState<boolean>(false);
  const [reportDate, setReportDate] = React.useState<string>(() => getIndianTodayDate());
  const [whatsAppReportScope, setWhatsAppReportScope] = React.useState<'combined' | 'branch' | null>(null);
  const [whatsAppInitialMode, setWhatsAppInitialMode] = React.useState<'snapshot' | 'pdf'>('snapshot');
  const combinedSectionRef = React.useRef<HTMLElement>(null);
  const branchSectionRef = React.useRef<HTMLElement>(null);
  const todayDateIST = getIndianTodayDate();
  const isReportToday = reportDate === todayDateIST;

  const handleSelectReportDate = React.useCallback((nextDDMMYYYY: string) => {
    if (!nextDDMMYYYY || isAfterTodayIST(nextDDMMYYYY)) return;
    setReportDate(nextDDMMYYYY);
  }, []);

  const openWhatsAppDispatch = React.useCallback(
    (scope: 'combined' | 'branch', mode: 'snapshot' | 'pdf' = 'snapshot') => {
      setWhatsAppInitialMode(mode);
      setWhatsAppReportScope(scope);
    },
    []
  );
  const visibleBranches = React.useMemo(() => {
    if (allowedBranchIds && allowedBranchIds.length > 0) {
      const filtered = BRANCHES.filter((b) => allowedBranchIds.includes(b.id));
      if (filtered.length > 0) return filtered;
    }
    return BRANCHES;
  }, [allowedBranchIds]);

  const getCategoriesForBranch = React.useCallback(
    (branchId: string): StockCategoryId[] => {
      const baseList =
        branchId === FACTORY_BRANCH_ID ? ALL_FACTORY_CATEGORIES : ALL_STOCK_CATEGORIES;
      if (allowedCategories && allowedCategories.length > 0) {
        const filtered = baseList.filter((c) => allowedCategories.includes(c));
        if (filtered.length > 0) return filtered;
      }
      return baseList;
    },
    [allowedCategories]
  );

  const isSingleBranchLocked = visibleBranches.length === 1;

  const visibleBranchIdSet = React.useMemo(
    () => new Set(visibleBranches.map((b) => b.id)),
    [visibleBranches]
  );

  const allIndexedSerials = React.useMemo(() => {
    const entries: Array<{ category: StockCategoryId; item: BatterySerialItem }> = [];
    const pushMap = (category: StockCategoryId, map: Record<string, BatterySerialItem>) => {
      Object.values(map || {}).forEach((item) => {
        if (!item || !item.serialNo) return;
        const bId = item.branchId || DEFAULT_BRANCH_ID;
        if (!visibleBranchIdSet.has(bId)) return;
        entries.push({ category, item });
      });
    };
    pushMap('battery', serials);
    pushMap('charger', chargerSerials);
    pushMap('vehicle', vehicleSerials);
    pushMap('chassis', chassisSerials);
    pushMap('motor', motorSerials);
    pushMap('controller', controllerSerials);
    return entries;
  }, [
    serials,
    chargerSerials,
    vehicleSerials,
    chassisSerials,
    motorSerials,
    controllerSerials,
    visibleBranchIdSet,
  ]);

  const serialSearchMatches = React.useMemo(() => {
    const q = serialSearchQuery.trim().replace(/\s+/g, ' ').toLowerCase();
    const qTokens = q ? q.split(' ').filter(Boolean) : [];
    if (!q || qTokens.length === 0) return [];
    const matched = allIndexedSerials.filter(({ item }) => {
      if (!item?.serialNo?.trim() || /-(OUT|REP|SVC|RCV)-/i.test(item.serialNo)) return false;
      const histPartners = Array.isArray(item.history)
        ? item.history.flatMap((e) => [e?.partner, e?.vehicleOrLocation]).filter(Boolean)
        : [];
      const haystack = [
        item.serialNo,
        item.chassisNo,
        item.motorNo,
        item.controllerNo,
        item.batchNo,
        item.inwardPartner,
        item.outwardPartner,
        ...histPartners,
      ]
        .filter(Boolean)
        .join(' ')
        .replace(/\s+/g, ' ')
        .toLowerCase();
      return haystack.includes(q) || qTokens.every((tok) => haystack.includes(tok));
    });

    matched.sort((a, b) => {
      const aExact = a.item.serialNo.toLowerCase() === q ? 0 : 1;
      const bExact = b.item.serialNo.toLowerCase() === q ? 0 : 1;
      if (aExact !== bExact) return aExact - bExact;
      const aInStock = a.item.status === 'in_stock' ? 0 : 1;
      const bInStock = b.item.status === 'in_stock' ? 0 : 1;
      if (aInStock !== bInStock) return aInStock - bInStock;
      return a.item.serialNo.localeCompare(b.item.serialNo);
    });

    return matched;
  }, [allIndexedSerials, serialSearchQuery]);

  const [selectedBranchId, setSelectedBranchId] = React.useState<string>(
    () =>
      visibleBranches.find((b) => b.id === currentBranchId)?.id ||
      visibleBranches[0]?.id ||
      'chandravadni_naka'
  );
  const [viewStep, setViewStep] = React.useState<'branches' | 'categories'>(() =>
    isSingleBranchLocked ? 'categories' : 'branches'
  );

  React.useEffect(() => {
    if (isSingleBranchLocked && visibleBranches[0]) {
      setSelectedBranchId(visibleBranches[0].id);
      setViewStep('categories');
    } else if (visibleBranches.some((b) => b.id === currentBranchId)) {
      setSelectedBranchId(currentBranchId);
    } else if (visibleBranches[0]) {
      setSelectedBranchId(visibleBranches[0].id);
    }
  }, [visibleBranches, isSingleBranchLocked, currentBranchId]);

  const selectedBranch =
    visibleBranches.find((b) => b.id === selectedBranchId) || visibleBranches[0] || BRANCHES[0];
  const visibleCategories = React.useMemo(
    () => getCategoriesForBranch(selectedBranch.id),
    [getCategoriesForBranch, selectedBranch.id]
  );
  const baseCategoriesForSelected =
    selectedBranch.id === FACTORY_BRANCH_ID ? ALL_FACTORY_CATEGORIES : ALL_STOCK_CATEGORIES;

  const getBranchIcon = (number: number) => {
    switch (number) {
      case 1:
        return <Building2 className="w-6 h-6 text-blue-600" />;
      case 2:
        return <Factory className="w-6 h-6 text-emerald-600" />;
      case 3:
        return <Truck className="w-6 h-6 text-amber-600" />;
      case 4:
        return <Wrench className="w-6 h-6 text-rose-600" />;
      case 5:
        return <Car className="w-6 h-6 text-indigo-600" />;
      default:
        return <Building2 className="w-6 h-6 text-slate-600" />;
    }
  };

  React.useEffect(() => {
    setIsItemInsightsExpanded(false);
  }, [selectedBranch.id, viewStep]);

  const handleBranchClick = (branchId: string) => {
    setSelectedBranchId(branchId);
    setViewStep('categories');
    setBranchSerialSearchQuery('');
    setInsightFilter('all');
    setIsItemInsightsExpanded(false);
    onSelectBranch?.(branchId);
  };

  const dateScopedCombinedSummary = React.useMemo(() => {
    const byBranch: Record<
      string,
      BranchStockOverviewItem & {
        isExactDate: boolean;
        inwardUnits: number;
        outwardUnits: number;
      }
    > = {};
    let batteriesStd = 0;
    let batteriesLeadAcid = 0;
    let batteriesRepair = 0;
    let batteriesService = 0;
    let batteries = 0;
    let chargers = 0;
    let vehicles = 0;
    let totalUnits = 0;
    let anyExactOnDate = false;

    visibleBranches.forEach((b) => {
      const batSnap = getBranchRecordSnapshotAsOfDate(records, b.id, reportDate, columns);
      const chgSnap = getBranchRecordSnapshotAsOfDate(
        chargerLedgers,
        b.id,
        reportDate,
        chargerColumns
      );
      const vehSnap = getBranchRecordSnapshotAsOfDate(
        vehicleLedgers,
        b.id,
        reportDate,
        vehicleColumns
      );

      const batTotals = batSnap.record ? calculateRecordTotals(batSnap.record, columns) : null;
      const chgTotals = chgSnap.record
        ? calculateRecordTotals(chgSnap.record, chargerColumns)
        : null;
      const vehTotals = vehSnap.record
        ? calculateRecordTotals(vehSnap.record, vehicleColumns)
        : null;

      const bBatStd = Math.max(0, batTotals?.closingStockTotal || 0);
      const bBatLead = Math.max(0, batTotals?.leadAcid.closing || 0);
      const bBatRepair = Math.max(0, batTotals?.repair.closing || 0);
      const bBatService = Math.max(0, batTotals?.service.closing || 0);
      const bBat = bBatStd + bBatLead + bBatRepair + bBatService;

      const fallbackBranch = isReportToday ? stockSummary?.byBranch[b.id] : undefined;
      const bChg = chgSnap.record
        ? Math.max(
            0,
            (chgTotals?.closingStockTotal || 0) +
              (chgTotals?.repair.closing || 0) +
              (chgTotals?.service.closing || 0)
          )
        : fallbackBranch?.chargers ?? 0;

      const bVeh = vehSnap.record
        ? Math.max(
            0,
            (vehTotals?.closingStockTotal || 0) +
              (vehTotals?.repair.closing || 0) +
              (vehTotals?.service.closing || 0)
          )
        : fallbackBranch?.vehicles ?? 0;

      const bTot = bBat + bChg + bVeh;
      const isExactDate = batSnap.isExactDate || chgSnap.isExactDate || vehSnap.isExactDate;
      if (isExactDate) anyExactOnDate = true;

      const inwardUnits =
        (batSnap.isExactDate
          ? Math.max(0, batTotals?.inStockTotal || 0) +
            Math.max(0, batTotals?.repair.in || 0) +
            Math.max(0, batTotals?.service.in || 0) +
            Math.max(0, batTotals?.leadAcid.in || 0)
          : 0) +
        (chgSnap.isExactDate
          ? Math.max(0, chgTotals?.inStockTotal || 0) +
            Math.max(0, chgTotals?.repair.in || 0) +
            Math.max(0, chgTotals?.service.in || 0)
          : 0) +
        (vehSnap.isExactDate
          ? Math.max(0, vehTotals?.inStockTotal || 0) +
            Math.max(0, vehTotals?.repair.in || 0) +
            Math.max(0, vehTotals?.service.in || 0)
          : 0);

      const outwardUnits =
        (batSnap.isExactDate
          ? Math.abs(batTotals?.outStockTotal || 0) +
            Math.abs(batTotals?.repair.out || 0) +
            Math.abs(batTotals?.service.out || 0) +
            Math.abs(batTotals?.leadAcid.out || 0)
          : 0) +
        (chgSnap.isExactDate
          ? Math.abs(chgTotals?.outStockTotal || 0) +
            Math.abs(chgTotals?.repair.out || 0) +
            Math.abs(chgTotals?.service.out || 0)
          : 0) +
        (vehSnap.isExactDate
          ? Math.abs(vehTotals?.outStockTotal || 0) +
            Math.abs(vehTotals?.repair.out || 0) +
            Math.abs(vehTotals?.service.out || 0)
          : 0);

      batteriesStd += bBatStd;
      batteriesLeadAcid += bBatLead;
      batteriesRepair += bBatRepair;
      batteriesService += bBatService;
      batteries += bBat;
      chargers += bChg;
      vehicles += bVeh;
      totalUnits += bTot;

      byBranch[b.id] = {
        branchId: b.id,
        latestDate: batSnap.sourceDate || chgSnap.sourceDate || vehSnap.sourceDate || null,
        batteriesStd: bBatStd,
        batteriesLeadAcid: bBatLead,
        batteriesRepair: bBatRepair,
        batteriesService: bBatService,
        batteries: bBat,
        chargers: bChg,
        vehicles: bVeh,
        totalUnits: bTot,
        isExactDate,
        inwardUnits,
        outwardUnits,
      };
    });

    const getFactoryCompClosing = (ledMap: Record<string, DayRecord>, cols: BatteryColumn[]) => {
      if (!visibleBranchIdSet.has(FACTORY_BRANCH_ID)) return 0;
      const snap = getBranchRecordSnapshotAsOfDate(ledMap, FACTORY_BRANCH_ID, reportDate, cols);
      if (!snap.record) return 0;
      const t = calculateRecordTotals(snap.record, cols);
      return Math.max(0, (t.closingStockTotal || 0) + (t.repair.closing || 0) + (t.service.closing || 0));
    };

    return {
      byBranch,
      anyExactOnDate,
      combined: {
        batteriesStd,
        batteriesLeadAcid,
        batteriesRepair,
        batteriesService,
        batteries,
        chargers,
        vehicles,
        chassis: getFactoryCompClosing(chassisLedgers, chassisColumns),
        motors: getFactoryCompClosing(motorLedgers, motorColumns),
        controllers: getFactoryCompClosing(controllerLedgers, controllerColumns),
        totalUnits,
      },
    };
  }, [
    visibleBranches,
    visibleBranchIdSet,
    reportDate,
    isReportToday,
    stockSummary,
    records,
    columns,
    chargerLedgers,
    chargerColumns,
    vehicleLedgers,
    vehicleColumns,
    chassisLedgers,
    chassisColumns,
    motorLedgers,
    motorColumns,
    controllerLedgers,
    controllerColumns,
  ]);

  const selectedBranchInsights = React.useMemo(() => {
    const branchId = selectedBranch.id;

    const buildCategoryInsights = (
      cat: 'battery' | 'charger' | 'vehicle' | 'chassis' | 'motor' | 'controller',
      ledgerMap: Record<string, DayRecord>,
      cols: BatteryColumn[],
      serMap: Record<string, BatterySerialItem>
    ) => {
      const snap = getBranchRecordSnapshotAsOfDate(ledgerMap, branchId, reportDate, cols);
      const latestRec = snap.record;
      const totals = latestRec ? calculateRecordTotals(latestRec, cols) : null;
      const mainCols =
        cat === 'battery' ? cols.filter((c) => !isStandaloneBatteryColumn(c)) : cols;

      const models = mainCols.map((col) => {
        const opening = Math.max(0, Number(latestRec?.stock?.[col.id] || 0));
        const inward = Math.max(0, Number(latestRec?.inStock?.[col.id] || 0));
        const outward = Math.abs(Number(latestRec?.outStock?.[col.id] || 0));
        const closing = Math.max(0, Number(totals?.closingStock?.[col.id] ?? 0));
        return {
          id: col.id,
          name: col.name,
          opening,
          inward,
          outward,
          closing,
          isSpecial: false,
        };
      });

      const repairClosing = Math.max(0, Number(totals?.repair.closing || 0));
      const serviceClosing = Math.max(0, Number(totals?.service.closing || 0));
      const leadAcidClosing =
        cat === 'battery' ? Math.max(0, Number(totals?.leadAcid.closing || 0)) : 0;
      const stdClosing = models.reduce((s, m) => s + m.closing, 0);
      const totalClosing = stdClosing + leadAcidClosing + repairClosing + serviceClosing;

      const openingTotal =
        Math.max(0, Number(totals?.openingStockTotal || 0)) +
        Math.max(0, Number(totals?.repair.open || 0)) +
        Math.max(0, Number(totals?.service.open || 0)) +
        (cat === 'battery' ? Math.max(0, Number(totals?.leadAcid.open || 0)) : 0);
      const inwardTotal =
        Math.max(0, Number(totals?.inStockTotal || 0)) +
        Math.max(0, Number(totals?.repair.in || 0)) +
        Math.max(0, Number(totals?.service.in || 0)) +
        (cat === 'battery' ? Math.max(0, Number(totals?.leadAcid.in || 0)) : 0);
      const outwardTotal =
        Math.abs(Number(totals?.outStockTotal || 0)) +
        Math.abs(Number(totals?.repair.out || 0)) +
        Math.abs(Number(totals?.service.out || 0)) +
        (cat === 'battery' ? Math.abs(Number(totals?.leadAcid.out || 0)) : 0);

      const branchSerials = Object.values(serMap || {}).filter(
        (s) => s && s.serialNo && (s.branchId || DEFAULT_BRANCH_ID) === branchId
      );
      const inStockSerials = branchSerials.filter((s) => s.status === 'in_stock').length;
      const leadAcidSerials =
        cat === 'battery'
          ? branchSerials.filter(
              (s) =>
                s.status === 'in_stock' &&
                (isLeadAcidBatteryColumn(s.modelId) ||
                  isLeadAcidBatteryColumn(s.modelName || ''))
            ).length
          : 0;
      const repairSerials = branchSerials.filter((s) => s.status === 'in_repair').length;
      const serviceSerials = branchSerials.filter((s) => s.status === 'service_standby').length;

      // Vehicle model-by-colour stock in this branch only
      const colourByModel: Record<string, Array<{ colour: string; count: number }>> = {};
      if (cat === 'vehicle' && latestRec?.colourLedger) {
        Object.entries(latestRec.colourLedger).forEach(([modelId, cMap]) => {
          const entries: Array<{ colour: string; count: number }> = [];
          Object.entries(cMap || {}).forEach(([cName, val]) => {
            const closing = Math.max(
              0,
              Number(val?.opening || 0) + Number(val?.in || 0) + Number(val?.out || 0)
            );
            if (closing > 0) {
              entries.push({ colour: cName, count: closing });
            }
          });
          entries.sort((a, b) => b.count - a.count);
          if (entries.length > 0) {
            colourByModel[modelId] = entries;
          }
        });
      }

      return {
        category: cat,
        latestDate: snap.sourceDate,
        isExactDate: snap.isExactDate,
        openingTotal,
        inwardTotal,
        outwardTotal,
        stdClosing,
        leadAcidClosing,
        repairClosing,
        serviceClosing,
        totalClosing,
        models,
        zeroStockModels: models.filter((m) => m.closing === 0).map((m) => m.name),
        inStockSerials,
        leadAcidSerials,
        repairSerials,
        serviceSerials,
        colourByModel,
      };
    };

    const battery = visibleCategories.includes('battery')
      ? buildCategoryInsights('battery', records, columns, serials)
      : null;
    const charger = visibleCategories.includes('charger')
      ? buildCategoryInsights('charger', chargerLedgers, chargerColumns, chargerSerials)
      : null;
    const vehicle = visibleCategories.includes('vehicle')
      ? buildCategoryInsights('vehicle', vehicleLedgers, vehicleColumns, vehicleSerials)
      : null;
    const chassis =
      branchId === FACTORY_BRANCH_ID && visibleCategories.includes('chassis')
        ? buildCategoryInsights('chassis', chassisLedgers, chassisColumns, chassisSerials)
        : null;
    const motor =
      branchId === FACTORY_BRANCH_ID && visibleCategories.includes('motor')
        ? buildCategoryInsights('motor', motorLedgers, motorColumns, motorSerials)
        : null;
    const controller =
      branchId === FACTORY_BRANCH_ID && visibleCategories.includes('controller')
        ? buildCategoryInsights('controller', controllerLedgers, controllerColumns, controllerSerials)
        : null;

    const primaryList = [battery, charger, vehicle].filter(Boolean) as NonNullable<
      typeof battery
    >[];
    const totalUnits =
      (battery?.totalClosing || 0) +
      (charger?.totalClosing || 0) +
      (vehicle?.totalClosing || 0);
    const totalInwardLatest = primaryList.reduce((s, c) => s + c.inwardTotal, 0);
    const totalOutwardLatest = primaryList.reduce((s, c) => s + c.outwardTotal, 0);
    const totalRepairAndService = primaryList.reduce(
      (s, c) => s + c.repairClosing + c.serviceClosing,
      0
    );
    const totalTrackedInStockSerials = primaryList.reduce((s, c) => s + c.inStockSerials, 0);
    const latestDate =
      battery?.latestDate || vehicle?.latestDate || charger?.latestDate || null;
    const hasExactDateEntry = primaryList.some((c) => Boolean((c as any).isExactDate));

    let topModel: { name: string; closing: number; categoryLabel: string } | null = null;
    primaryList.forEach((catData) => {
      const catLabel = getCategoryMeta(catData.category).label;
      catData.models.forEach((m) => {
        if (m.closing > 0 && (!topModel || m.closing > topModel.closing)) {
          topModel = { name: m.name, closing: m.closing, categoryLabel: catLabel };
        }
      });
    });

    const zeroStockAlerts = primaryList.flatMap((catData) =>
      catData.zeroStockModels.map((name) => `${getCategoryMeta(catData.category).label}: ${name}`)
    );

    return {
      battery,
      charger,
      vehicle,
      chassis,
      motor,
      controller,
      primaryList,
      totalUnits,
      totalInwardLatest,
      totalOutwardLatest,
      totalRepairAndService,
      totalTrackedInStockSerials,
      latestDate,
      hasExactDateEntry,
      topModel: topModel as { name: string; closing: number; categoryLabel: string } | null,
      zeroStockAlerts,
    };
  }, [
    selectedBranch.id,
    reportDate,
    visibleCategories,
    records,
    columns,
    serials,
    chargerLedgers,
    chargerColumns,
    chargerSerials,
    vehicleLedgers,
    vehicleColumns,
    vehicleSerials,
    chassisLedgers,
    chassisColumns,
    chassisSerials,
    motorLedgers,
    motorColumns,
    motorSerials,
    controllerLedgers,
    controllerColumns,
    controllerSerials,
  ]);

  const branchSerialMatches = React.useMemo(() => {
    const q = branchSerialSearchQuery.trim().replace(/\s+/g, ' ').toLowerCase();
    const qTokens = q ? q.split(' ').filter(Boolean) : [];
    if (!q || qTokens.length === 0) return [];
    const matched = allIndexedSerials.filter(({ category, item }) => {
      if (!item?.serialNo?.trim() || /-(OUT|REP|SVC|RCV)-/i.test(item.serialNo)) return false;
      if ((item.branchId || DEFAULT_BRANCH_ID) !== selectedBranch.id) return false;
      if (!visibleCategories.includes(category)) return false;
      const histPartners = Array.isArray(item.history)
        ? item.history.flatMap((e) => [e?.partner, e?.vehicleOrLocation]).filter(Boolean)
        : [];
      const haystack = [
        item.serialNo,
        item.chassisNo,
        item.motorNo,
        item.controllerNo,
        item.batchNo,
        item.inwardPartner,
        item.outwardPartner,
        ...histPartners,
      ]
        .filter(Boolean)
        .join(' ')
        .replace(/\s+/g, ' ')
        .toLowerCase();
      return haystack.includes(q) || qTokens.every((tok) => haystack.includes(tok));
    });
    matched.sort((a, b) => {
      const aExact = a.item.serialNo.toLowerCase() === q ? 0 : 1;
      const bExact = b.item.serialNo.toLowerCase() === q ? 0 : 1;
      if (aExact !== bExact) return aExact - bExact;
      const aInStock = a.item.status === 'in_stock' ? 0 : 1;
      const bInStock = b.item.status === 'in_stock' ? 0 : 1;
      if (aInStock !== bInStock) return aInStock - bInStock;
      return a.item.serialNo.localeCompare(b.item.serialNo);
    });
    return matched;
  }, [allIndexedSerials, branchSerialSearchQuery, selectedBranch.id, visibleCategories]);

  const content = (
    <div className="w-full max-w-4xl mx-auto space-y-6">
      {/* Top Banner & Breadcrumb */}
      <div className="bg-slate-900 text-white rounded-2xl p-6 sm:p-8 shadow-xl border border-slate-800 relative overflow-hidden">
        <div className="absolute right-0 top-0 translate-x-8 -translate-y-8 w-64 h-64 bg-blue-600/10 rounded-full blur-3xl pointer-events-none"></div>

        <div className="relative z-10 flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-blue-500/20 border border-blue-400/30 text-blue-300 text-xs font-semibold mb-3">
              <Boxes className="w-3.5 h-3.5" />
              <span>
                {isMasterView
                  ? 'Administrator Overview · All 5 Branches'
                  : visibleBranches.length > 1
                  ? `Multi-Branch Access · ${visibleBranches.length} Branches`
                  : `${visibleBranches[0]?.shortName || 'Branch'} Inventory Register`}
              </span>
            </div>
            <h1 className="text-xl sm:text-2xl font-black text-white tracking-tight">
              {viewStep === 'branches'
                ? isMasterView
                  ? 'Administrator — Combined Stock & Branches'
                  : `Combined Stock & Branches (${visibleBranches.length} Locations)`
                : `Select Stock Category for ${selectedBranch.shortName}`}
            </h1>
            <p className="text-xs sm:text-sm text-slate-300 mt-1 max-w-xl">
              {viewStep === 'branches'
                ? isMasterView
                  ? 'Combined stock totals across all 5 branches for Batteries, Chargers, and Vehicles. Select any branch below to open its registers.'
                  : `Combined stock totals across your ${visibleBranches.length} assigned branches. Select any branch below to open its registers.`
                : `Showing ${visibleCategories.length} of ${baseCategoriesForSelected.length} permitted stock register${visibleCategories.length === 1 ? '' : 's'} for ${selectedBranch.shortName}.`}
            </p>
          </div>

          {/* Quick Breadcrumb Switch */}
          {viewStep === 'categories' && !isSingleBranchLocked && (
            <button
              onClick={() => setViewStep('branches')}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-bold text-slate-200 bg-slate-800 hover:bg-slate-750 border border-slate-700 rounded-lg transition-colors cursor-pointer self-start md:self-auto"
            >
              <span>← All {visibleBranches.length} Branches</span>
            </button>
          )}
        </div>
      </div>

      {/* STEP 1: Combined Stock Summary + 5 Branches Selection Grid */}
      {viewStep === 'branches' ? (
        <div className="space-y-6">
          {stockSummary && visibleBranches.length > 1 && (
            <section ref={combinedSectionRef} className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
              <div className="px-5 py-4 bg-slate-50 border-b border-slate-200 space-y-3.5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-sm font-black text-slate-900 uppercase tracking-wider flex items-center gap-2">
                      <ShieldCheck className="w-4 h-4 text-blue-600" />
                      <span>
                        Total Stock Combinedly Present in {isMasterView ? 'All' : 'Your'}{' '}
                        {visibleBranches.length} Branches
                      </span>
                    </h2>
                    <p className="text-xs text-slate-500 mt-0.5">
                      Live combined closing inventory across your {visibleBranches.length} accessible branches for Batteries, Chargers, and Vehicles
                    </p>
                  </div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <div className="px-3.5 py-1.5 rounded-lg bg-slate-900 text-white text-xs font-bold font-mono tabular-nums">
                      Combined Stock ({reportDate}): {dateScopedCombinedSummary.combined.totalUnits} units
                    </div>
                    <button
                      type="button"
                      onClick={() => openWhatsAppDispatch('combined', 'snapshot')}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-xs transition-colors cursor-pointer"
                      title="Send Combined All-Branches Stock Report to WhatsApp"
                    >
                      <MessageSquare className="w-3.5 h-3.5" />
                      <span>Send to WhatsApp</span>
                    </button>
                  </div>
                </div>

                {/* Global Serial Number Search Across All Branches & Categories */}
                <div className="bg-white rounded-xl border border-slate-200 p-2.5 sm:p-3 shadow-2xs space-y-2.5">
                  <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                    <div className="relative flex-1">
                      <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        type="text"
                        value={serialSearchQuery}
                        onChange={(e) => setSerialSearchQuery(e.target.value)}
                        placeholder="Search by Serial No., Chassis/Motor/Controller No., or Customer / Dealer Name..."
                        className="w-full pl-9 pr-8 py-2 text-xs font-medium text-slate-900 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:bg-white focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
                      />
                      {serialSearchQuery && (
                        <button
                          type="button"
                          onClick={() => setSerialSearchQuery('')}
                          aria-label="Clear serial search"
                          className="absolute right-2.5 top-1/2 -translate-y-1/2 p-0.5 text-slate-400 hover:text-slate-700 rounded cursor-pointer"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                    <div className="text-[11px] font-semibold text-slate-500 px-1 shrink-0 tabular-nums">
                      {serialSearchQuery.trim()
                        ? `${serialSearchMatches.length} match${serialSearchMatches.length === 1 ? '' : 'es'}`
                        : `${allIndexedSerials.length} tracked serials`}
                    </div>
                  </div>

                  {serialSearchQuery.trim() && (
                    <div className="border-t border-slate-100 pt-2.5">
                      {serialSearchMatches.length === 0 ? (
                        <div className="py-4 text-center text-xs text-slate-500">
                          No serial number matching <strong className="font-mono text-slate-800">&quot;{serialSearchQuery.trim()}&quot;</strong> found across any branch.
                        </div>
                      ) : (
                        <div className="max-h-72 overflow-y-auto divide-y divide-slate-100 rounded-lg border border-slate-200 bg-slate-50/40">
                          {serialSearchMatches.slice(0, 25).map(({ category, item }) => {
                            const branchId = item.branchId || DEFAULT_BRANCH_ID;
                            const branchObj = BRANCHES.find((b) => b.id === branchId);
                            const catMeta = getCategoryMeta(category);
                            const statusConfig =
                              item.status === 'in_stock'
                                ? {
                                    label: 'Present in Stock',
                                    cls: 'bg-emerald-100 text-emerald-800 border-emerald-200',
                                  }
                                : item.status === 'in_repair'
                                ? {
                                    label: 'In Repair',
                                    cls: 'bg-amber-100 text-amber-800 border-amber-200',
                                  }
                                : item.status === 'service_standby'
                                ? {
                                    label: 'Service Standby',
                                    cls: 'bg-indigo-100 text-indigo-800 border-indigo-200',
                                  }
                                : {
                                    label: 'Dispatched / Out',
                                    cls: 'bg-rose-100 text-rose-800 border-rose-200',
                                  };

                            return (
                              <div
                                key={`${category}-${branchId}-${item.serialNo}`}
                                className="p-2.5 sm:px-3.5 bg-white hover:bg-blue-50/40 transition-colors flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                              >
                                <div className="min-w-0 space-y-1">
                                  <div className="flex items-center gap-2 flex-wrap">
                                    <span className="font-mono text-xs font-extrabold text-slate-900 bg-slate-100 px-2 py-0.5 rounded border border-slate-200">
                                      {item.serialNo}
                                    </span>
                                    <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded bg-blue-50 text-blue-800 border border-blue-200">
                                      {catMeta.label}
                                    </span>
                                    <span className={`text-[10px] font-bold px-2 py-0.5 rounded border ${statusConfig.cls}`}>
                                      {statusConfig.label}
                                    </span>
                                    <span className="text-xs font-bold text-slate-700">
                                      {item.modelName}
                                      {item.batchNo ? ` (${item.batchNo})` : ''}
                                    </span>
                                  </div>

                                  <div className="flex items-center gap-3 flex-wrap text-[11px] text-slate-600">
                                    <span className="inline-flex items-center gap-1 font-bold text-slate-900">
                                      <MapPin className="w-3.5 h-3.5 text-blue-600 shrink-0" />
                                      <span>
                                        Branch: {branchObj ? branchObj.name : branchId}
                                      </span>
                                    </span>
                                    {item.chassisNo && (
                                      <span className="font-mono text-[10px] text-slate-500">
                                        Chassis: {item.chassisNo}
                                      </span>
                                    )}
                                    {item.motorNo && (
                                      <span className="font-mono text-[10px] text-slate-500">
                                        Motor: {item.motorNo}
                                      </span>
                                    )}
                                    {item.controllerNo && (
                                      <span className="font-mono text-[10px] text-slate-500">
                                        Controller: {item.controllerNo}
                                      </span>
                                    )}
                                    {(item.outwardPartner || item.inwardPartner) && (
                                      <span className="text-indigo-700 font-semibold">
                                        Customer / Dealer:{' '}
                                        {item.status === 'dispatched'
                                          ? item.outwardPartner || item.inwardPartner
                                          : item.inwardPartner || item.outwardPartner}
                                      </span>
                                    )}
                                    {item.status === 'dispatched' &&
                                      (item.outwardPartner || item.outwardCause || item.currentHolderOrLocation) && (
                                        <span className="text-rose-700 font-medium">
                                          Outward: {item.outwardPartner || item.currentHolderOrLocation || item.outwardCause}
                                          {item.outwardDate ? ` (${item.outwardDate})` : ''}
                                        </span>
                                      )}
                                  </div>
                                </div>

                                <button
                                  type="button"
                                  onClick={() => onSelectBranchAndCategory(branchId, category)}
                                  className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 text-[11px] font-bold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-md cursor-pointer shrink-0 self-start sm:self-center"
                                >
                                  <span>Open {branchObj?.shortName || 'Branch'}</span>
                                  <ArrowRight className="w-3 h-3" />
                                </button>
                              </div>
                            );
                          })}
                          {serialSearchMatches.length > 25 && (
                            <div className="px-3 py-2 text-[11px] text-slate-500 bg-slate-50 text-center">
                              Showing first 25 of {serialSearchMatches.length} matching serial numbers. Type more characters to narrow down.
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>

              <div className="p-4 sm:p-5 space-y-5">
                {/* Report Date Selector & Quantity Snapshot / All-Serials PDF WhatsApp Dispatch */}
                <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 p-3 rounded-xl bg-slate-50 border border-slate-200">
                  <div className="flex items-center flex-wrap gap-2">
                    <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white border border-slate-200 text-xs font-bold text-slate-800">
                      <Calendar className="w-3.5 h-3.5 text-blue-600 shrink-0" />
                      <span>Report Date:</span>
                      <span className="font-mono text-slate-950">{reportDate}</span>
                    </div>
                    <div data-no-snapshot="true" className="inline-flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => handleSelectReportDate(addDaysToDateString(reportDate, -1))}
                        className="p-1.5 rounded-lg bg-white border border-slate-200 text-slate-600 hover:text-slate-900 hover:bg-slate-100 cursor-pointer"
                        title="Previous Date"
                      >
                        <ChevronLeft className="w-3.5 h-3.5" />
                      </button>
                      <input
                        type="date"
                        max={getIndianTodayISODate()}
                        value={toISODateString(reportDate)}
                        onChange={(e) => {
                          const ddmm = fromISODateString(e.target.value);
                          if (ddmm) handleSelectReportDate(ddmm);
                        }}
                        aria-label="Select combined report date"
                        className="text-xs font-mono font-semibold text-slate-800 bg-white border border-slate-300 rounded-lg px-2 py-1 cursor-pointer focus:outline-none focus:border-blue-500"
                      />
                      <button
                        type="button"
                        onClick={() => handleSelectReportDate(addDaysToDateString(reportDate, 1))}
                        disabled={isReportToday}
                        className="p-1.5 rounded-lg bg-white border border-slate-200 text-slate-600 hover:text-slate-900 hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
                        title={isReportToday ? 'Already at today' : 'Next Date'}
                      >
                        <ChevronRight className="w-3.5 h-3.5" />
                      </button>
                      {!isReportToday && (
                        <button
                          type="button"
                          onClick={() => handleSelectReportDate(todayDateIST)}
                          className="px-2.5 py-1 rounded-lg bg-amber-100 hover:bg-amber-200 text-amber-900 border border-amber-300 text-[11px] font-bold cursor-pointer"
                        >
                          Today
                        </button>
                      )}
                    </div>
                    <span className="text-[11px] text-slate-500 font-medium">
                      {dateScopedCombinedSummary.anyExactOnDate
                        ? `Showing stock & movements as of ${reportDate}`
                        : `Carried-forward closing balance as of ${reportDate}`}
                    </span>
                  </div>

                  <div data-no-snapshot="true" className="flex flex-wrap items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => openWhatsAppDispatch('combined', 'snapshot')}
                      className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-xs transition-colors cursor-pointer"
                      title={`Share quantity-focused snapshot for ${reportDate} on WhatsApp`}
                    >
                      <Camera className="w-3.5 h-3.5 shrink-0" />
                      <span>Share Snapshot (WhatsApp)</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => openWhatsAppDispatch('combined', 'pdf')}
                      className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold shadow-xs transition-colors cursor-pointer"
                      title={`Generate & send PDF report (includes all serials + quantities) for ${reportDate} on WhatsApp`}
                    >
                      <FileText className="w-3.5 h-3.5 shrink-0" />
                      <span>PDF Report (With Serials)</span>
                    </button>
                  </div>
                </div>

                {/* 3 Combined Category Totals (Interactive Buttons) */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => setSelectedDetailCategory('battery')}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setSelectedDetailCategory('battery');
                      }
                    }}
                    className="p-4 rounded-xl border-2 border-blue-200 bg-blue-50/40 cursor-pointer hover:border-blue-400 hover:bg-blue-50/80 hover:shadow-md active:scale-[0.99] transition-all group select-none focus:outline-none focus:ring-2 focus:ring-blue-500"
                    title="Click to view detailed model-wise battery stock breakdown"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-extrabold text-blue-900 uppercase tracking-wider group-hover:text-blue-700">
                        Total Batteries
                      </span>
                      <div className="w-8 h-8 rounded-lg bg-blue-100 text-blue-700 border border-blue-200 group-hover:bg-blue-600 group-hover:text-white transition-colors flex items-center justify-center shrink-0">
                        <BatteryCharging className="w-4 h-4" />
                      </div>
                    </div>
                    <div className="text-3xl font-black text-slate-900 font-mono tabular-nums mt-2">
                      {dateScopedCombinedSummary.combined.batteries}
                    </div>
                    <div className="mt-1 flex items-center justify-between gap-2">
                      <span className="text-[11px] text-slate-600 font-medium tabular-nums">
                        Std {dateScopedCombinedSummary.combined.batteriesStd} · Lead Acid{' '}
                        {dateScopedCombinedSummary.combined.batteriesLeadAcid} · Repair{' '}
                        {dateScopedCombinedSummary.combined.batteriesRepair} · Service{' '}
                        {dateScopedCombinedSummary.combined.batteriesService}
                      </span>
                      <span className="inline-flex items-center gap-0.5 text-[10px] font-bold text-blue-700 group-hover:translate-x-0.5 transition-transform shrink-0">
                        <span>Details</span>
                        <ArrowRight className="w-3 h-3" />
                      </span>
                    </div>
                  </div>

                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => setSelectedDetailCategory('charger')}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setSelectedDetailCategory('charger');
                      }
                    }}
                    className="p-4 rounded-xl border-2 border-amber-200 bg-amber-50/40 cursor-pointer hover:border-amber-400 hover:bg-amber-50/80 hover:shadow-md active:scale-[0.99] transition-all group select-none focus:outline-none focus:ring-2 focus:ring-amber-500"
                    title="Click to view detailed model-wise charger stock breakdown"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-extrabold text-amber-900 uppercase tracking-wider group-hover:text-amber-700">
                        Total Chargers
                      </span>
                      <div className="w-8 h-8 rounded-lg bg-amber-100 text-amber-700 border border-amber-200 group-hover:bg-amber-600 group-hover:text-white transition-colors flex items-center justify-center shrink-0">
                        <Zap className="w-4 h-4" />
                      </div>
                    </div>
                    <div className="text-3xl font-black text-slate-900 font-mono tabular-nums mt-2">
                      {dateScopedCombinedSummary.combined.chargers}
                    </div>
                    <div className="mt-1 flex items-center justify-between gap-2">
                      <span className="text-[11px] text-slate-600 font-medium tabular-nums">
                        Combined across {visibleBranches.length} branches
                      </span>
                      <span className="inline-flex items-center gap-0.5 text-[10px] font-bold text-amber-700 group-hover:translate-x-0.5 transition-transform shrink-0">
                        <span>Details</span>
                        <ArrowRight className="w-3 h-3" />
                      </span>
                    </div>
                  </div>

                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => setSelectedDetailCategory('vehicle')}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setSelectedDetailCategory('vehicle');
                      }
                    }}
                    className="p-4 rounded-xl border-2 border-emerald-200 bg-emerald-50/40 cursor-pointer hover:border-emerald-400 hover:bg-emerald-50/80 hover:shadow-md active:scale-[0.99] transition-all group select-none focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    title="Click to view detailed model and colour-wise vehicle stock breakdown"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-extrabold text-emerald-900 uppercase tracking-wider group-hover:text-emerald-700">
                        Total Vehicles
                      </span>
                      <div className="w-8 h-8 rounded-lg bg-emerald-100 text-emerald-700 border border-emerald-200 group-hover:bg-emerald-600 group-hover:text-white transition-colors flex items-center justify-center shrink-0">
                        <Car className="w-4 h-4" />
                      </div>
                    </div>
                    <div className="text-3xl font-black text-slate-900 font-mono tabular-nums mt-2">
                      {dateScopedCombinedSummary.combined.vehicles}
                    </div>
                    <div className="mt-1 flex items-center justify-between gap-2">
                      <span className="text-[11px] text-slate-600 font-medium tabular-nums">
                        Combined across {visibleBranches.length} branches
                      </span>
                      <span className="inline-flex items-center gap-0.5 text-[10px] font-bold text-emerald-700 group-hover:translate-x-0.5 transition-transform shrink-0">
                        <span>Details</span>
                        <ArrowRight className="w-3 h-3" />
                      </span>
                    </div>
                  </div>
                </div>

                {/* Small-Size Factory Component Stock Strip: Chassis, Motor, Controller (only if Factory branch + categories permitted) */}
                {visibleBranchIdSet.has(FACTORY_BRANCH_ID) && (() => {
                  const factoryCats = getCategoriesForBranch(FACTORY_BRANCH_ID);
                  const showChassis = factoryCats.includes('chassis');
                  const showMotor = factoryCats.includes('motor');
                  const showController = factoryCats.includes('controller');
                  if (!showChassis && !showMotor && !showController) return null;
                  return (
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                      {showChassis && (
                        <div
                          onClick={() => onSelectBranchAndCategory(FACTORY_BRANCH_ID, 'chassis')}
                          className="px-3 py-2.5 rounded-lg border border-cyan-200 bg-cyan-50/40 hover:border-cyan-400 transition-colors cursor-pointer flex items-center justify-between gap-2"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <div className="w-6 h-6 rounded-md bg-cyan-100 text-cyan-700 border border-cyan-200 flex items-center justify-center shrink-0">
                              <Shield className="w-3.5 h-3.5" />
                            </div>
                            <div className="min-w-0">
                              <div className="text-[11px] font-bold text-cyan-950 uppercase tracking-wide truncate">
                                Chassis Stock
                              </div>
                              <div className="text-[10px] text-slate-500 truncate">
                                Factory (Branch 5)
                              </div>
                            </div>
                          </div>
                          <span className="text-lg font-extrabold text-slate-900 font-mono tabular-nums shrink-0">
                            {dateScopedCombinedSummary.combined.chassis}
                          </span>
                        </div>
                      )}

                      {showMotor && (
                        <div
                          onClick={() => onSelectBranchAndCategory(FACTORY_BRANCH_ID, 'motor')}
                          className="px-3 py-2.5 rounded-lg border border-purple-200 bg-purple-50/40 hover:border-purple-400 transition-colors cursor-pointer flex items-center justify-between gap-2"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <div className="w-6 h-6 rounded-md bg-purple-100 text-purple-700 border border-purple-200 flex items-center justify-center shrink-0">
                              <Cog className="w-3.5 h-3.5" />
                            </div>
                            <div className="min-w-0">
                              <div className="text-[11px] font-bold text-purple-950 uppercase tracking-wide truncate">
                                Motor Stock
                              </div>
                              <div className="text-[10px] text-slate-500 truncate">
                                Factory (Branch 5)
                              </div>
                            </div>
                          </div>
                          <span className="text-lg font-extrabold text-slate-900 font-mono tabular-nums shrink-0">
                            {dateScopedCombinedSummary.combined.motors}
                          </span>
                        </div>
                      )}

                      {showController && (
                        <div
                          onClick={() => onSelectBranchAndCategory(FACTORY_BRANCH_ID, 'controller')}
                          className="px-3 py-2.5 rounded-lg border border-orange-200 bg-orange-50/40 hover:border-orange-400 transition-colors cursor-pointer flex items-center justify-between gap-2"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <div className="w-6 h-6 rounded-md bg-orange-100 text-orange-700 border border-orange-200 flex items-center justify-center shrink-0">
                              <Cpu className="w-3.5 h-3.5" />
                            </div>
                            <div className="min-w-0">
                              <div className="text-[11px] font-bold text-orange-950 uppercase tracking-wide truncate">
                                Controller Stock
                              </div>
                              <div className="text-[10px] text-slate-500 truncate">
                                Factory (Branch 5)
                              </div>
                            </div>
                          </div>
                          <span className="text-lg font-extrabold text-slate-900 font-mono tabular-nums shrink-0">
                            {dateScopedCombinedSummary.combined.controllers}
                          </span>
                        </div>
                      )}
                    </div>
                  );
                })()}

                {/* Branch-by-Branch Stock Breakdown Table */}
                <div className="border border-slate-200 rounded-xl overflow-hidden">
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs border-collapse">
                      <thead>
                        <tr className="bg-slate-50 text-slate-600 font-bold border-b border-slate-200">
                          <th className="py-2.5 px-3 text-left">Branch</th>
                          <th className="py-2.5 px-3 text-left">As Of Date</th>
                          <th className="py-2.5 px-3 text-right text-blue-900">Batteries</th>
                          <th className="py-2.5 px-3 text-right text-amber-900">Chargers</th>
                          <th className="py-2.5 px-3 text-right text-emerald-900">Vehicles</th>
                          <th className="py-2.5 px-3 text-right">Total Stock</th>
                          <th data-no-snapshot="true" className="py-2.5 px-3 text-right">Action</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 tabular-nums">
                        {visibleBranches.map((branch) => {
                          const row = dateScopedCombinedSummary.byBranch[branch.id];
                          return (
                            <tr
                              key={`summary-${branch.id}`}
                              onClick={() => handleBranchClick(branch.id)}
                              className="hover:bg-blue-50/40 cursor-pointer transition-colors"
                            >
                              <td className="py-2.5 px-3 font-bold text-slate-900 whitespace-nowrap">
                                {branch.name}
                              </td>
                              <td className="py-2.5 px-3 font-mono text-slate-600 whitespace-nowrap">
                                {row?.isExactDate ? reportDate : row?.latestDate ? `${row.latestDate} (Carry)` : '—'}
                              </td>
                              <td className="py-2.5 px-3 text-right font-mono font-bold text-blue-900">
                                {row?.batteries ?? 0}
                              </td>
                              <td className="py-2.5 px-3 text-right font-mono font-bold text-amber-900">
                                {row?.chargers ?? 0}
                              </td>
                              <td className="py-2.5 px-3 text-right font-mono font-bold text-emerald-900">
                                {row?.vehicles ?? 0}
                              </td>
                              <td className="py-2.5 px-3 text-right font-mono font-extrabold text-slate-900">
                                {row?.totalUnits ?? 0}
                              </td>
                              <td data-no-snapshot="true" className="py-2.5 px-3 text-right whitespace-nowrap">
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleBranchClick(branch.id);
                                  }}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-bold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-md cursor-pointer"
                                >
                                  <span>Open</span>
                                  <ArrowRight className="w-3 h-3" />
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                      <tfoot>
                        <tr className="bg-slate-900 text-white font-bold tabular-nums border-t-2 border-slate-700">
                          <td className="py-2.5 px-3 whitespace-nowrap" colSpan={2}>
                            Combined Total ({visibleBranches.length} Branches) · {reportDate}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono text-blue-300">
                            {dateScopedCombinedSummary.combined.batteries}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono text-amber-300">
                            {dateScopedCombinedSummary.combined.chargers}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono text-emerald-300">
                            {dateScopedCombinedSummary.combined.vehicles}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono text-white">
                            {dateScopedCombinedSummary.combined.totalUnits}
                          </td>
                          <td data-no-snapshot="true" className="py-2.5 px-3 text-right text-[11px] text-slate-300">
                            All Stock
                          </td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                </div>
              </div>
            </section>
          )}

          <div className="space-y-4">
            <div className="flex items-center justify-between px-1">
              <h2 className="text-sm font-bold text-slate-800 uppercase tracking-wider flex items-center gap-2">
                <Layers className="w-4 h-4 text-blue-600" />
                <span>
                  Open Branch ({visibleBranches.length}{' '}
                  {visibleBranches.length === 1 ? 'Location' : 'Locations'})
                </span>
              </h2>
              <span className="text-xs text-slate-500 font-medium">
                Click any branch below to open its stock register
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {visibleBranches.map((branch) => {
              const isSelected = branch.id === currentBranchId;
              return (
                <div
                  key={branch.id}
                  onClick={() => handleBranchClick(branch.id)}
                  className={`group relative p-5 rounded-2xl border-2 transition-all cursor-pointer bg-white hover:shadow-lg ${
                    isSelected
                      ? 'border-blue-600 ring-4 ring-blue-500/10 shadow-md'
                      : 'border-slate-200 hover:border-blue-400'
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-start gap-3.5">
                      <div className="p-3 bg-slate-50 border border-slate-200 group-hover:bg-blue-50 group-hover:border-blue-200 rounded-xl transition-colors">
                        {getBranchIcon(branch.number)}
                      </div>
                      <div>
                        <div className="flex items-center gap-2 flex-wrap">
                          <h3 className="text-base font-black text-slate-900 group-hover:text-blue-600 transition-colors">
                            {branch.name}
                          </h3>
                          {branch.badge && (
                            <span
                              className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                                branch.number === 1
                                  ? 'bg-blue-100 text-blue-800 border border-blue-200'
                                  : 'bg-slate-100 text-slate-700 border border-slate-200'
                              }`}
                            >
                              {branch.badge}
                            </span>
                          )}
                          {(pendingTransfersByBranch[branch.id] || 0) > 0 && (
                            <span className="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-amber-400 text-slate-950 border border-amber-500 animate-pulse">
                              {pendingTransfersByBranch[branch.id]} Receive Goods
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-slate-500 mt-0.5 font-medium">{branch.subtitle}</p>

                        <div className="mt-3 space-y-1 text-[11px] text-slate-600">
                          <div className="flex items-center gap-1.5">
                            <MapPin className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                            <span>{branch.address}</span>
                          </div>
                          {branch.contactPerson && (
                            <div className="flex items-center gap-1.5">
                              <User className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                              <span>{branch.contactPerson}</span>
                              {branch.phone && (
                                <span className="font-mono text-slate-500">({branch.phone})</span>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="p-2 rounded-lg bg-slate-50 text-slate-400 group-hover:bg-blue-600 group-hover:text-white transition-all shrink-0">
                      <ChevronRight className="w-5 h-5" />
                    </div>
                  </div>

                  {/* Stock Highlights footer */}
                  {(() => {
                    const branchCats = getCategoriesForBranch(branch.id);
                    const bSummary = stockSummary?.byBranch[branch.id];
                    return (
                      <div className="mt-4 pt-3 border-t border-slate-100 flex items-center justify-between text-xs text-slate-500 flex-wrap gap-2">
                        <div className="flex items-center gap-2.5 flex-wrap">
                          {branchCats.includes('battery') && (
                            <span className="flex items-center gap-1 text-slate-700 font-semibold">
                              <BatteryCharging className="w-3.5 h-3.5 text-blue-600" />
                              <span>
                                Battery
                                {bSummary ? `: ${bSummary.batteries}` : ''}
                              </span>
                            </span>
                          )}
                          {branchCats.includes('charger') && (
                            <span className="flex items-center gap-1 text-slate-700 font-semibold">
                              <Zap className="w-3.5 h-3.5 text-amber-600" />
                              <span>
                                Charger
                                {bSummary ? `: ${bSummary.chargers}` : ''}
                              </span>
                            </span>
                          )}
                          {branchCats.includes('vehicle') && (
                            <span className="flex items-center gap-1 text-slate-700 font-semibold">
                              <Car className="w-3.5 h-3.5 text-emerald-600" />
                              <span>
                                Vehicle
                                {bSummary ? `: ${bSummary.vehicles}` : ''}
                              </span>
                            </span>
                          )}
                          {branch.id === FACTORY_BRANCH_ID && branchCats.includes('chassis') && (
                            <span className="flex items-center gap-1 text-slate-700 font-semibold">
                              <Shield className="w-3.5 h-3.5 text-cyan-600" />
                              <span>Chassis</span>
                            </span>
                          )}
                          {branch.id === FACTORY_BRANCH_ID && branchCats.includes('motor') && (
                            <span className="flex items-center gap-1 text-slate-700 font-semibold">
                              <Cog className="w-3.5 h-3.5 text-purple-600" />
                              <span>Motor</span>
                            </span>
                          )}
                          {branch.id === FACTORY_BRANCH_ID && branchCats.includes('controller') && (
                            <span className="flex items-center gap-1 text-slate-700 font-semibold">
                              <Cpu className="w-3.5 h-3.5 text-orange-600" />
                              <span>Controller</span>
                            </span>
                          )}
                        </div>

                        <span className="text-blue-600 font-bold group-hover:translate-x-0.5 transition-transform flex items-center gap-1">
                          <span>Open Branch</span>
                          <ArrowRight className="w-3.5 h-3.5" />
                        </span>
                      </div>
                    );
                  })()}
                </div>
              );
            })}
            </div>
          </div>
        </div>
      ) : (
        /* STEP 2: Branch-Only Dashboard + Insights + Stock Category Selection */
        <div className="space-y-6">
          {/* BRANCH-SPECIFIC DASHBOARD & ITEM INSIGHTS */}
          <section ref={branchSectionRef} className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
            <div className="px-5 py-4 bg-slate-50 border-b border-slate-200 space-y-3.5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-black text-slate-900 uppercase tracking-wider flex items-center gap-2">
                    <ShieldCheck className="w-4 h-4 text-blue-600" />
                    <span>Total Stock Present in {selectedBranch.name}</span>
                  </h2>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Live closing inventory and item insights present in {selectedBranch.shortName} only
                    {selectedBranchInsights.latestDate ? ` · Latest register: ${selectedBranchInsights.latestDate}` : ''}
                  </p>
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  <div className="px-3.5 py-1.5 rounded-lg bg-slate-900 text-white text-xs font-bold font-mono tabular-nums">
                    {selectedBranch.shortName} Stock ({reportDate}): {selectedBranchInsights.totalUnits} units
                  </div>
                  <button
                    type="button"
                    onClick={() => openWhatsAppDispatch('branch', 'snapshot')}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-xs transition-colors cursor-pointer"
                    title={`Send ${selectedBranch.shortName} Stock Report to WhatsApp`}
                  >
                    <MessageSquare className="w-3.5 h-3.5" />
                    <span>Send to WhatsApp</span>
                  </button>
                </div>
              </div>

              {/* Branch-Scoped Serial Number Search */}
              <div className="bg-white rounded-xl border border-slate-200 p-2.5 sm:p-3 shadow-2xs space-y-2.5">
                <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                  <div className="relative flex-1">
                    <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={branchSerialSearchQuery}
                      onChange={(e) => setBranchSerialSearchQuery(e.target.value)}
                      placeholder={`Search by Serial No. or Customer / Dealer Name in ${selectedBranch.shortName}...`}
                      className="w-full pl-9 pr-8 py-2 text-xs font-medium text-slate-900 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:bg-white focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
                    />
                    {branchSerialSearchQuery && (
                      <button
                        type="button"
                        onClick={() => setBranchSerialSearchQuery('')}
                        aria-label="Clear branch serial search"
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 p-0.5 text-slate-400 hover:text-slate-700 rounded cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                  <div className="text-[11px] font-semibold text-slate-500 px-1 shrink-0 tabular-nums">
                    {branchSerialSearchQuery.trim()
                      ? `${branchSerialMatches.length} match${branchSerialMatches.length === 1 ? '' : 'es'}`
                      : `${allIndexedSerials.filter((e) => (e.item.branchId || DEFAULT_BRANCH_ID) === selectedBranch.id && visibleCategories.includes(e.category)).length} serials in branch`}
                  </div>
                </div>

                {branchSerialSearchQuery.trim() && (
                  <div className="border-t border-slate-100 pt-2.5">
                    {branchSerialMatches.length === 0 ? (
                      <div className="py-4 text-center text-xs text-slate-500">
                        No serial number matching <strong className="font-mono text-slate-800">&quot;{branchSerialSearchQuery.trim()}&quot;</strong> found in {selectedBranch.shortName}.
                      </div>
                    ) : (
                      <div className="max-h-60 overflow-y-auto divide-y divide-slate-100 rounded-lg border border-slate-200 bg-slate-50/40">
                        {branchSerialMatches.slice(0, 20).map(({ category, item }) => {
                          const catMeta = getCategoryMeta(category);
                          const statusConfig =
                            item.status === 'in_stock'
                              ? { label: 'Present in Stock', cls: 'bg-emerald-100 text-emerald-800 border-emerald-200' }
                              : item.status === 'in_repair'
                              ? { label: 'In Repair', cls: 'bg-amber-100 text-amber-800 border-amber-200' }
                              : item.status === 'service_standby'
                              ? { label: 'Service Standby', cls: 'bg-indigo-100 text-indigo-800 border-indigo-200' }
                              : { label: 'Dispatched / Out', cls: 'bg-rose-100 text-rose-800 border-rose-200' };
                          return (
                            <div
                              key={`br-search-${category}-${item.serialNo}`}
                              className="p-2.5 sm:px-3.5 bg-white hover:bg-blue-50/40 transition-colors flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                            >
                              <div className="min-w-0 space-y-1">
                                <div className="flex items-center gap-2 flex-wrap">
                                  <span className="font-mono text-xs font-extrabold text-slate-900 bg-slate-100 px-2 py-0.5 rounded border border-slate-200">
                                    {item.serialNo}
                                  </span>
                                  <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded bg-blue-50 text-blue-800 border border-blue-200">
                                    {catMeta.label}
                                  </span>
                                  <span className={`text-[10px] font-bold px-2 py-0.5 rounded border ${statusConfig.cls}`}>
                                    {statusConfig.label}
                                  </span>
                                  <span className="text-xs font-bold text-slate-700">
                                    {item.modelName}
                                    {item.batchNo ? ` (${item.batchNo})` : ''}
                                  </span>
                                </div>
                                {(item.chassisNo || item.motorNo || item.controllerNo) && (
                                  <div className="flex items-center gap-3 flex-wrap text-[10px] font-mono text-slate-500">
                                    {item.chassisNo && <span>Chassis: {item.chassisNo}</span>}
                                    {item.motorNo && <span>Motor: {item.motorNo}</span>}
                                    {item.controllerNo && <span>Controller: {item.controllerNo}</span>}
                                  </div>
                                )}
                              </div>
                              <button
                                type="button"
                                onClick={() => onSelectBranchAndCategory(selectedBranch.id, category)}
                                className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 text-[11px] font-bold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-md cursor-pointer shrink-0 self-start sm:self-center"
                              >
                                <span>Open {catMeta.label}</span>
                                <ArrowRight className="w-3 h-3" />
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>

            <div className="p-4 sm:p-5 space-y-5">
              {/* Report Date Selector & Quantity Snapshot / All-Serials PDF WhatsApp Dispatch */}
              <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 p-3 rounded-xl bg-slate-50 border border-slate-200">
                <div className="flex items-center flex-wrap gap-2">
                  <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white border border-slate-200 text-xs font-bold text-slate-800">
                    <Calendar className="w-3.5 h-3.5 text-blue-600 shrink-0" />
                    <span>Report Date:</span>
                    <span className="font-mono text-slate-950">{reportDate}</span>
                  </div>
                  <div data-no-snapshot="true" className="inline-flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => handleSelectReportDate(addDaysToDateString(reportDate, -1))}
                      className="p-1.5 rounded-lg bg-white border border-slate-200 text-slate-600 hover:text-slate-900 hover:bg-slate-100 cursor-pointer"
                      title="Previous Date"
                    >
                      <ChevronLeft className="w-3.5 h-3.5" />
                    </button>
                    <input
                      type="date"
                      max={getIndianTodayISODate()}
                      value={toISODateString(reportDate)}
                      onChange={(e) => {
                        const ddmm = fromISODateString(e.target.value);
                        if (ddmm) handleSelectReportDate(ddmm);
                      }}
                      aria-label={`Select report date for ${selectedBranch.shortName}`}
                      className="text-xs font-mono font-semibold text-slate-800 bg-white border border-slate-300 rounded-lg px-2 py-1 cursor-pointer focus:outline-none focus:border-blue-500"
                    />
                    <button
                      type="button"
                      onClick={() => handleSelectReportDate(addDaysToDateString(reportDate, 1))}
                      disabled={isReportToday}
                      className="p-1.5 rounded-lg bg-white border border-slate-200 text-slate-600 hover:text-slate-900 hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
                      title={isReportToday ? 'Already at today' : 'Next Date'}
                    >
                      <ChevronRight className="w-3.5 h-3.5" />
                    </button>
                    {!isReportToday && (
                      <button
                        type="button"
                        onClick={() => handleSelectReportDate(todayDateIST)}
                        className="px-2.5 py-1 rounded-lg bg-amber-100 hover:bg-amber-200 text-amber-900 border border-amber-300 text-[11px] font-bold cursor-pointer"
                      >
                        Today
                      </button>
                    )}
                  </div>
                  <span className="text-[11px] text-slate-500 font-medium">
                    {selectedBranchInsights.hasExactDateEntry
                      ? `Exact register entries on ${reportDate}`
                      : selectedBranchInsights.latestDate
                      ? `Carried forward from ${selectedBranchInsights.latestDate}`
                      : `No records up to ${reportDate}`}
                  </span>
                </div>

                <div data-no-snapshot="true" className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => openWhatsAppDispatch('branch', 'snapshot')}
                    className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-xs transition-colors cursor-pointer"
                    title={`Share quantity-focused snapshot for ${selectedBranch.shortName} (${reportDate}) on WhatsApp`}
                  >
                    <Camera className="w-3.5 h-3.5 shrink-0" />
                    <span>Share Snapshot (WhatsApp)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => openWhatsAppDispatch('branch', 'pdf')}
                    className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold shadow-xs transition-colors cursor-pointer"
                    title={`Generate & send PDF report (includes all serials + quantities) for ${selectedBranch.shortName} (${reportDate}) on WhatsApp`}
                  >
                    <FileText className="w-3.5 h-3.5 shrink-0" />
                    <span>PDF Report (With Serials)</span>
                  </button>
                </div>
              </div>

              {/* Branch-Only Category Total KPI Cards */}
              {selectedBranchInsights.primaryList.length > 0 && (
                <div
                  className={`grid grid-cols-1 gap-3.5 ${
                    selectedBranchInsights.primaryList.length === 1
                      ? 'sm:grid-cols-1 max-w-sm'
                      : selectedBranchInsights.primaryList.length === 2
                      ? 'sm:grid-cols-2'
                      : 'sm:grid-cols-3'
                  }`}
                >
                  {selectedBranchInsights.battery && (
                    <div
                      role="button"
                      tabIndex={0}
                      onClick={() => setSelectedDetailCategory('battery')}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setSelectedDetailCategory('battery');
                        }
                      }}
                      className="p-4 rounded-xl border-2 border-blue-200 bg-blue-50/40 cursor-pointer hover:border-blue-400 hover:bg-blue-50/80 hover:shadow-md active:scale-[0.99] transition-all group select-none focus:outline-none focus:ring-2 focus:ring-blue-500"
                      title={`Click to view model-wise battery stock in ${selectedBranch.shortName}`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] font-extrabold text-blue-900 uppercase tracking-wider group-hover:text-blue-700">
                          Total Batteries
                        </span>
                        <div className="w-8 h-8 rounded-lg bg-blue-100 text-blue-700 border border-blue-200 group-hover:bg-blue-600 group-hover:text-white transition-colors flex items-center justify-center shrink-0">
                          <BatteryCharging className="w-4 h-4" />
                        </div>
                      </div>
                      <div className="text-3xl font-black text-slate-900 font-mono tabular-nums mt-2">
                        {selectedBranchInsights.battery.totalClosing}
                      </div>
                      <div className="mt-1 flex items-center justify-between gap-2">
                        <span className="text-[11px] text-slate-600 font-medium tabular-nums">
                          Std {selectedBranchInsights.battery.stdClosing} · Lead Acid{' '}
                          {selectedBranchInsights.battery.leadAcidClosing} · Repair{' '}
                          {selectedBranchInsights.battery.repairClosing} · Service{' '}
                          {selectedBranchInsights.battery.serviceClosing}
                        </span>
                        <span className="inline-flex items-center gap-0.5 text-[10px] font-bold text-blue-700 group-hover:translate-x-0.5 transition-transform shrink-0">
                          <span>Details</span>
                          <ArrowRight className="w-3 h-3" />
                        </span>
                      </div>
                    </div>
                  )}

                  {selectedBranchInsights.charger && (
                    <div
                      role="button"
                      tabIndex={0}
                      onClick={() => setSelectedDetailCategory('charger')}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setSelectedDetailCategory('charger');
                        }
                      }}
                      className="p-4 rounded-xl border-2 border-amber-200 bg-amber-50/40 cursor-pointer hover:border-amber-400 hover:bg-amber-50/80 hover:shadow-md active:scale-[0.99] transition-all group select-none focus:outline-none focus:ring-2 focus:ring-amber-500"
                      title={`Click to view model-wise charger stock in ${selectedBranch.shortName}`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] font-extrabold text-amber-900 uppercase tracking-wider group-hover:text-amber-700">
                          Total Chargers
                        </span>
                        <div className="w-8 h-8 rounded-lg bg-amber-100 text-amber-700 border border-amber-200 group-hover:bg-amber-600 group-hover:text-white transition-colors flex items-center justify-center shrink-0">
                          <Zap className="w-4 h-4" />
                        </div>
                      </div>
                      <div className="text-3xl font-black text-slate-900 font-mono tabular-nums mt-2">
                        {selectedBranchInsights.charger.totalClosing}
                      </div>
                      <div className="mt-1 flex items-center justify-between gap-2">
                        <span className="text-[11px] text-slate-600 font-medium tabular-nums">
                          Std {selectedBranchInsights.charger.stdClosing} · Repair{' '}
                          {selectedBranchInsights.charger.repairClosing} · Service{' '}
                          {selectedBranchInsights.charger.serviceClosing}
                        </span>
                        <span className="inline-flex items-center gap-0.5 text-[10px] font-bold text-amber-700 group-hover:translate-x-0.5 transition-transform shrink-0">
                          <span>Details</span>
                          <ArrowRight className="w-3 h-3" />
                        </span>
                      </div>
                    </div>
                  )}

                  {selectedBranchInsights.vehicle && (
                    <div
                      role="button"
                      tabIndex={0}
                      onClick={() => setSelectedDetailCategory('vehicle')}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setSelectedDetailCategory('vehicle');
                        }
                      }}
                      className="p-4 rounded-xl border-2 border-emerald-200 bg-emerald-50/40 cursor-pointer hover:border-emerald-400 hover:bg-emerald-50/80 hover:shadow-md active:scale-[0.99] transition-all group select-none focus:outline-none focus:ring-2 focus:ring-emerald-500"
                      title={`Click to view model and colour-wise vehicle stock in ${selectedBranch.shortName}`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] font-extrabold text-emerald-900 uppercase tracking-wider group-hover:text-emerald-700">
                          Total Vehicles
                        </span>
                        <div className="w-8 h-8 rounded-lg bg-emerald-100 text-emerald-700 border border-emerald-200 group-hover:bg-emerald-600 group-hover:text-white transition-colors flex items-center justify-center shrink-0">
                          <Car className="w-4 h-4" />
                        </div>
                      </div>
                      <div className="text-3xl font-black text-slate-900 font-mono tabular-nums mt-2">
                        {selectedBranchInsights.vehicle.totalClosing}
                      </div>
                      <div className="mt-1 flex items-center justify-between gap-2">
                        <span className="text-[11px] text-slate-600 font-medium tabular-nums">
                          Std {selectedBranchInsights.vehicle.stdClosing} · Repair{' '}
                          {selectedBranchInsights.vehicle.repairClosing} · Service{' '}
                          {selectedBranchInsights.vehicle.serviceClosing}
                        </span>
                        <span className="inline-flex items-center gap-0.5 text-[10px] font-bold text-emerald-700 group-hover:translate-x-0.5 transition-transform shrink-0">
                          <span>Details</span>
                          <ArrowRight className="w-3 h-3" />
                        </span>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Factory Branch Component Strip (Branch 5 Only) */}
              {selectedBranch.id === FACTORY_BRANCH_ID &&
                (selectedBranchInsights.chassis ||
                  selectedBranchInsights.motor ||
                  selectedBranchInsights.controller) && (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                    {selectedBranchInsights.chassis && (
                      <div
                        onClick={() => onSelectBranchAndCategory(FACTORY_BRANCH_ID, 'chassis')}
                        className="px-3 py-2.5 rounded-lg border border-cyan-200 bg-cyan-50/40 hover:border-cyan-400 transition-colors cursor-pointer flex items-center justify-between gap-2"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <div className="w-6 h-6 rounded-md bg-cyan-100 text-cyan-700 border border-cyan-200 flex items-center justify-center shrink-0">
                            <Shield className="w-3.5 h-3.5" />
                          </div>
                          <div className="min-w-0">
                            <div className="text-[11px] font-bold text-cyan-950 uppercase tracking-wide truncate">
                              Chassis Stock
                            </div>
                            <div className="text-[10px] text-slate-500 truncate">
                              In-stock: {selectedBranchInsights.chassis.inStockSerials} serials
                            </div>
                          </div>
                        </div>
                        <span className="text-lg font-extrabold text-slate-900 font-mono tabular-nums shrink-0">
                          {selectedBranchInsights.chassis.totalClosing}
                        </span>
                      </div>
                    )}

                    {selectedBranchInsights.motor && (
                      <div
                        onClick={() => onSelectBranchAndCategory(FACTORY_BRANCH_ID, 'motor')}
                        className="px-3 py-2.5 rounded-lg border border-purple-200 bg-purple-50/40 hover:border-purple-400 transition-colors cursor-pointer flex items-center justify-between gap-2"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <div className="w-6 h-6 rounded-md bg-purple-100 text-purple-700 border border-purple-200 flex items-center justify-center shrink-0">
                            <Cog className="w-3.5 h-3.5" />
                          </div>
                          <div className="min-w-0">
                            <div className="text-[11px] font-bold text-purple-950 uppercase tracking-wide truncate">
                              Motor Stock
                            </div>
                            <div className="text-[10px] text-slate-500 truncate">
                              In-stock: {selectedBranchInsights.motor.inStockSerials} serials
                            </div>
                          </div>
                        </div>
                        <span className="text-lg font-extrabold text-slate-900 font-mono tabular-nums shrink-0">
                          {selectedBranchInsights.motor.totalClosing}
                        </span>
                      </div>
                    )}

                    {selectedBranchInsights.controller && (
                      <div
                        onClick={() => onSelectBranchAndCategory(FACTORY_BRANCH_ID, 'controller')}
                        className="px-3 py-2.5 rounded-lg border border-orange-200 bg-orange-50/40 hover:border-orange-400 transition-colors cursor-pointer flex items-center justify-between gap-2"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <div className="w-6 h-6 rounded-md bg-orange-100 text-orange-700 border border-orange-200 flex items-center justify-center shrink-0">
                            <Cpu className="w-3.5 h-3.5" />
                          </div>
                          <div className="min-w-0">
                            <div className="text-[11px] font-bold text-orange-950 uppercase tracking-wide truncate">
                              Controller Stock
                            </div>
                            <div className="text-[10px] text-slate-500 truncate">
                              In-stock: {selectedBranchInsights.controller.inStockSerials} serials
                            </div>
                          </div>
                        </div>
                        <span className="text-lg font-extrabold text-slate-900 font-mono tabular-nums shrink-0">
                          {selectedBranchInsights.controller.totalClosing}
                        </span>
                      </div>
                    )}
                  </div>
                )}

              {/* BELOW TOTALS: BRANCH-ONLY ITEM INSIGHTS (MINIMISED BY DEFAULT IN ALL BRANCHES) */}
              {selectedBranchInsights.primaryList.length > 0 && (
                <div className="pt-4 border-t border-slate-200 space-y-4">
                  <div
                    role="button"
                    tabIndex={0}
                    aria-expanded={isItemInsightsExpanded}
                    onClick={() => setIsItemInsightsExpanded((prev) => !prev)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setIsItemInsightsExpanded((prev) => !prev);
                      }
                    }}
                    className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 p-3 rounded-xl bg-slate-50/80 hover:bg-slate-100/80 border border-slate-200 cursor-pointer transition-colors select-none"
                  >
                    <div className="min-w-0">
                      <h3 className="text-xs font-black text-slate-900 uppercase tracking-wider flex items-center gap-2 flex-wrap">
                        <BarChart3 className="w-4 h-4 text-blue-600 shrink-0" />
                        <span>Item Insights — {selectedBranch.shortName}</span>
                      </h3>
                      <p className="text-[11px] text-slate-500 mt-0.5">
                        {isItemInsightsExpanded
                          ? 'Model breakdown, colour distribution, movement summary & stock alerts for this branch'
                          : 'Minimised by default — click Maximise to view model breakdown, colour distribution & stock alerts'}
                      </p>
                    </div>

                    <div className="flex items-center gap-2 flex-wrap shrink-0 self-start sm:self-center">
                      {isItemInsightsExpanded && selectedBranchInsights.primaryList.length > 1 && (
                        <div
                          onClick={(e) => e.stopPropagation()}
                          onKeyDown={(e) => e.stopPropagation()}
                          className="inline-flex items-center gap-1 bg-white p-1 rounded-lg border border-slate-200 flex-wrap"
                        >
                          <button
                            type="button"
                            onClick={() => setInsightFilter('all')}
                            className={`px-2.5 py-1 rounded-md text-[11px] font-bold transition-colors cursor-pointer ${
                              insightFilter === 'all'
                                ? 'bg-slate-900 text-white shadow-2xs'
                                : 'text-slate-600 hover:text-slate-900'
                            }`}
                          >
                            All Items
                          </button>
                          {selectedBranchInsights.battery && (
                            <button
                              type="button"
                              onClick={() => setInsightFilter('battery')}
                              className={`px-2.5 py-1 rounded-md text-[11px] font-bold transition-colors cursor-pointer ${
                                insightFilter === 'battery'
                                  ? 'bg-blue-600 text-white shadow-2xs'
                                  : 'text-slate-600 hover:text-slate-900'
                              }`}
                            >
                              Batteries
                            </button>
                          )}
                          {selectedBranchInsights.charger && (
                            <button
                              type="button"
                              onClick={() => setInsightFilter('charger')}
                              className={`px-2.5 py-1 rounded-md text-[11px] font-bold transition-colors cursor-pointer ${
                                insightFilter === 'charger'
                                  ? 'bg-amber-600 text-white shadow-2xs'
                                  : 'text-slate-600 hover:text-slate-900'
                              }`}
                            >
                              Chargers
                            </button>
                          )}
                          {selectedBranchInsights.vehicle && (
                            <button
                              type="button"
                              onClick={() => setInsightFilter('vehicle')}
                              className={`px-2.5 py-1 rounded-md text-[11px] font-bold transition-colors cursor-pointer ${
                                insightFilter === 'vehicle'
                                  ? 'bg-emerald-600 text-white shadow-2xs'
                                  : 'text-slate-600 hover:text-slate-900'
                              }`}
                            >
                              Vehicles
                            </button>
                          )}
                        </div>
                      )}

                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-bold text-slate-700 bg-white border border-slate-200 shadow-2xs">
                        <span>{isItemInsightsExpanded ? 'Minimise' : 'Maximise'}</span>
                        {isItemInsightsExpanded ? (
                          <ChevronUp className="w-4 h-4" />
                        ) : (
                          <ChevronDown className="w-4 h-4" />
                        )}
                      </span>
                    </div>
                  </div>

                  {isItemInsightsExpanded && (
                    <>
                  {/* Quick Highlight Summary Strip */}
                  <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
                    <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-1">
                      <div className="text-[10px] font-bold text-slate-500 uppercase tracking-wider flex items-center gap-1">
                        <TrendingUp className="w-3 h-3 text-emerald-600" />
                        <span>Latest Day Movement</span>
                      </div>
                      <div className="flex items-center gap-2 text-xs font-mono font-extrabold tabular-nums">
                        <span className="text-emerald-700">+{selectedBranchInsights.totalInwardLatest} In</span>
                        <span className="text-slate-300">·</span>
                        <span className="text-rose-700">-{selectedBranchInsights.totalOutwardLatest} Out</span>
                      </div>
                      <div className="text-[10px] text-slate-500 truncate">
                        {selectedBranchInsights.latestDate ? `Date: ${selectedBranchInsights.latestDate}` : 'No entries recorded yet'}
                      </div>
                    </div>

                    <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-1">
                      <div className="text-[10px] font-bold text-slate-500 uppercase tracking-wider flex items-center gap-1">
                        <CheckCircle2 className="w-3 h-3 text-blue-600" />
                        <span>Top Stocked Model</span>
                      </div>
                      <div className="text-xs font-extrabold text-slate-900 truncate">
                        {selectedBranchInsights.topModel
                          ? `${selectedBranchInsights.topModel.name} (${selectedBranchInsights.topModel.closing})`
                          : 'No stock yet'}
                      </div>
                      <div className="text-[10px] text-slate-500 truncate">
                        {selectedBranchInsights.topModel
                          ? `${selectedBranchInsights.topModel.categoryLabel} in ${selectedBranch.shortName}`
                          : 'Add stock to view top model'}
                      </div>
                    </div>

                    <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-1">
                      <div className="text-[10px] font-bold text-slate-500 uppercase tracking-wider flex items-center gap-1">
                        <AlertCircle className="w-3 h-3 text-amber-600" />
                        <span>Zero-Stock Models</span>
                      </div>
                      <div className="text-xs font-extrabold text-slate-900 font-mono tabular-nums">
                        {selectedBranchInsights.zeroStockAlerts.length} model{selectedBranchInsights.zeroStockAlerts.length === 1 ? '' : 's'} at 0
                      </div>
                      <div className="text-[10px] text-slate-500 truncate" title={selectedBranchInsights.zeroStockAlerts.join(', ')}>
                        {selectedBranchInsights.zeroStockAlerts.length > 0
                          ? selectedBranchInsights.zeroStockAlerts.slice(0, 2).join(', ')
                          : 'All standard models stocked'}
                      </div>
                    </div>

                    <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-1">
                      <div className="text-[10px] font-bold text-slate-500 uppercase tracking-wider flex items-center gap-1">
                        <TrendingDown className="w-3 h-3 text-indigo-600" />
                        <span>Tracked &amp; Service</span>
                      </div>
                      <div className="text-xs font-extrabold text-slate-900 font-mono tabular-nums">
                        {selectedBranchInsights.totalTrackedInStockSerials} Serials · {selectedBranchInsights.totalRepairAndService} Rep/Svc
                      </div>
                      <div className="text-[10px] text-slate-500 truncate">
                        {(pendingTransfersByBranch[selectedBranch.id] || 0) > 0
                          ? `${pendingTransfersByBranch[selectedBranch.id]} incoming transfer pending`
                          : `In ${selectedBranch.shortName} inventory`}
                      </div>
                    </div>
                  </div>

                  {/* Model-by-Model Insights Per Category */}
                  <div className="space-y-3">
                    {selectedBranchInsights.primaryList
                      .filter((item) => insightFilter === 'all' || item.category === insightFilter)
                      .map((catData) => {
                        const isVehicle = catData.category === 'vehicle';
                        const isCharger = catData.category === 'charger';
                        const theme = isVehicle
                          ? {
                              border: 'border-emerald-200',
                              headerBg: 'bg-emerald-50/60 border-emerald-200',
                              title: 'text-emerald-950',
                              bar: 'bg-emerald-500',
                              btn: 'bg-emerald-600 hover:bg-emerald-700 text-white',
                              Icon: Car,
                              iconCls: 'text-emerald-700',
                              label: 'Vehicles',
                            }
                          : isCharger
                          ? {
                              border: 'border-amber-200',
                              headerBg: 'bg-amber-50/60 border-amber-200',
                              title: 'text-amber-950',
                              bar: 'bg-amber-500',
                              btn: 'bg-amber-600 hover:bg-amber-700 text-white',
                              Icon: Zap,
                              iconCls: 'text-amber-700',
                              label: 'Chargers',
                            }
                          : {
                              border: 'border-blue-200',
                              headerBg: 'bg-blue-50/60 border-blue-200',
                              title: 'text-blue-950',
                              bar: 'bg-blue-600',
                              btn: 'bg-blue-600 hover:bg-blue-700 text-white',
                              Icon: BatteryCharging,
                              iconCls: 'text-blue-700',
                              label: 'Batteries',
                            };
                        const CatIcon = theme.Icon;
                        const maxModelClosing = Math.max(
                          1,
                          ...catData.models.map((m) => m.closing),
                          catData.leadAcidClosing,
                          catData.repairClosing,
                          catData.serviceClosing
                        );

                        return (
                          <div
                            key={`insight-${selectedBranch.id}-${catData.category}`}
                            className={`rounded-xl border ${theme.border} overflow-hidden bg-white`}
                          >
                            <div
                              className={`px-4 py-2.5 border-b ${theme.headerBg} flex flex-wrap items-center justify-between gap-2`}
                            >
                              <div className="flex items-center gap-2 flex-wrap">
                                <CatIcon className={`w-4 h-4 ${theme.iconCls} shrink-0`} />
                                <span className={`text-xs font-black uppercase tracking-wide ${theme.title}`}>
                                  {theme.label} in {selectedBranch.shortName}
                                </span>
                                <span className="text-[11px] font-mono font-bold px-2 py-0.5 rounded bg-white border border-slate-200 text-slate-800 tabular-nums">
                                  Total: {catData.totalClosing}
                                </span>
                                {catData.latestDate && (
                                  <span className="text-[10px] font-mono text-slate-500">
                                    Open {catData.openingTotal} · +{catData.inwardTotal} In · -{catData.outwardTotal} Out
                                  </span>
                                )}
                              </div>

                              <div className="flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => setSelectedDetailCategory(catData.category as StockCategoryId)}
                                  className="px-2.5 py-1 text-[11px] font-bold text-slate-700 bg-white hover:bg-slate-100 border border-slate-300 rounded-md cursor-pointer"
                                >
                                  Breakdown
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    onSelectBranchAndCategory(
                                      selectedBranch.id,
                                      catData.category as StockCategoryId
                                    )
                                  }
                                  className={`inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-bold rounded-md cursor-pointer ${theme.btn}`}
                                >
                                  <span>Open Register</span>
                                  <ArrowRight className="w-3 h-3" />
                                </button>
                              </div>
                            </div>

                            <div className="p-3.5 space-y-3">
                              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2.5">
                                {catData.models.map((m) => {
                                  const pct = Math.round((m.closing / maxModelClosing) * 100);
                                  const modelColours = catData.colourByModel[m.id] || [];
                                  return (
                                    <div
                                      key={m.id}
                                      className={`p-2.5 rounded-lg border text-xs space-y-1.5 ${
                                        m.closing > 0
                                          ? 'bg-slate-50/60 border-slate-200'
                                          : 'bg-slate-50/30 border-slate-100 text-slate-400'
                                      }`}
                                    >
                                      <div className="flex items-center justify-between gap-1">
                                        <span className="font-bold text-slate-800 truncate text-[11px]" title={m.name}>
                                          {m.name}
                                        </span>
                                        <span
                                          className={`font-mono font-black text-sm tabular-nums ${
                                            m.closing > 0 ? 'text-slate-900' : 'text-slate-400'
                                          }`}
                                        >
                                          {m.closing}
                                        </span>
                                      </div>
                                      <div className="w-full h-1.5 bg-slate-200/70 rounded-full overflow-hidden">
                                        <div
                                          className={`h-full rounded-full ${m.closing > 0 ? theme.bar : 'bg-transparent'}`}
                                          style={{ width: `${m.closing > 0 ? Math.max(8, pct) : 0}%` }}
                                        ></div>
                                      </div>
                                      {(m.inward > 0 || m.outward > 0) && (
                                        <div className="text-[10px] font-mono text-slate-500 tabular-nums">
                                          {m.inward > 0 && <span className="text-emerald-700 mr-1.5">+{m.inward}</span>}
                                          {m.outward > 0 && <span className="text-rose-700">-{m.outward}</span>}
                                        </div>
                                      )}
                                      {isVehicle && modelColours.length > 0 && (
                                        <div className="flex flex-wrap gap-1 pt-0.5">
                                          {modelColours.slice(0, 4).map((c) => (
                                            <span
                                              key={c.colour}
                                              className="px-1.5 py-0.5 rounded bg-white border border-slate-200 text-[9px] font-semibold text-slate-700"
                                            >
                                              {c.colour}: {c.count}
                                            </span>
                                          ))}
                                          {modelColours.length > 4 && (
                                            <span className="text-[9px] text-slate-500 font-semibold">
                                              +{modelColours.length - 4} more
                                            </span>
                                          )}
                                        </div>
                                      )}
                                    </div>
                                  );
                                })}

                                {/* Repair & Service Pills */}
                                <div className="p-2.5 rounded-lg border border-slate-200 bg-slate-50/60 text-xs space-y-1.5">
                                  <div className="flex items-center justify-between gap-1">
                                    <span className="font-bold text-slate-700 truncate text-[11px]">
                                      {getSpecialModelLabel('repair', catData.category as StockCategoryId, 'short')}
                                    </span>
                                    <span className="font-mono font-black text-sm text-slate-900 tabular-nums">
                                      {catData.repairClosing}
                                    </span>
                                  </div>
                                  <div className="text-[10px] text-slate-500">
                                    Serials in repair: {catData.repairSerials}
                                  </div>
                                </div>

                                <div className="p-2.5 rounded-lg border border-slate-200 bg-slate-50/60 text-xs space-y-1.5">
                                  <div className="flex items-center justify-between gap-1">
                                    <span className="font-bold text-slate-700 truncate text-[11px]">
                                      {getSpecialModelLabel('service', catData.category as StockCategoryId, 'short')}
                                    </span>
                                    <span className="font-mono font-black text-sm text-slate-900 tabular-nums">
                                      {catData.serviceClosing}
                                    </span>
                                  </div>
                                  <div className="text-[10px] text-slate-500">
                                    Service standby: {catData.serviceSerials}
                                  </div>
                                </div>

                                {catData.category === 'battery' && (
                                  <div className="p-2.5 rounded-lg border border-sky-200 bg-sky-50/60 text-xs space-y-1.5">
                                    <div className="flex items-center justify-between gap-1">
                                      <span className="font-bold text-sky-900 truncate text-[11px]">
                                        {getSpecialModelLabel(LEAD_ACID_BATTERY_COL_ID, 'battery', 'short')}
                                      </span>
                                      <span className="font-mono font-black text-sm text-sky-950 tabular-nums">
                                        {catData.leadAcidClosing}
                                      </span>
                                    </div>
                                    <div className="text-[10px] text-sky-700">
                                      In-stock serials: {catData.leadAcidSerials}
                                    </div>
                                  </div>
                                )}
                              </div>

                              <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[11px] text-slate-500 border-t border-slate-100">
                                <span>
                                  Tracked in-stock serials in {selectedBranch.shortName}:{' '}
                                  <strong className="font-mono text-slate-800">{catData.inStockSerials}</strong>
                                  {catData.stdClosing + catData.leadAcidClosing > catData.inStockSerials && (
                                    <span className="text-amber-700 font-semibold ml-1.5">
                                      ({catData.stdClosing + catData.leadAcidClosing - catData.inStockSerials} unassigned)
                                    </span>
                                  )}
                                </span>
                                {catData.zeroStockModels.length > 0 && (
                                  <span className="text-amber-700 font-medium truncate">
                                    Out of stock: {catData.zeroStockModels.join(', ')}
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                  </div>
                    </>
                  )}
                </div>
              )}
            </div>
          </section>

          {/* Stock Category Selection Cards for the Chosen Branch */}
          <div className="space-y-4">
          <div className="flex items-center justify-between px-1">
            <div className="flex items-center gap-2">
              <span className="text-xs font-bold px-2 py-0.5 rounded bg-blue-100 text-blue-900 border border-blue-200">
                {selectedBranch.code}
              </span>
              <h2 className="text-sm font-bold text-slate-800 uppercase tracking-wider">
                {selectedBranch.name} — Select Inventory Category
              </h2>
            </div>
            {!isSingleBranchLocked && (
              <button
                onClick={() => setViewStep('branches')}
                className="text-xs text-blue-600 hover:text-blue-800 font-bold cursor-pointer"
              >
                Switch Branch
              </button>
            )}
          </div>

          {selectedBranch.id === FACTORY_BRANCH_ID ? (
            <div className="space-y-4">
              {/* 1. VEHICLE STOCK CARD (Top Primary Card for Vehicle Manufacturing Factory) */}
              {visibleCategories.includes('vehicle') && (
                <div
                  onClick={() => onSelectBranchAndCategory(selectedBranch.id, 'vehicle')}
                  className="group relative p-5 sm:p-6 rounded-2xl border-2 border-emerald-200 hover:border-emerald-500 bg-white hover:shadow-xl transition-all cursor-pointer flex flex-col justify-between"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="p-3.5 bg-emerald-50 text-emerald-700 border border-emerald-200 rounded-xl group-hover:bg-emerald-600 group-hover:text-white transition-colors">
                      <Car className="w-8 h-8" />
                    </div>
                    <div className="flex items-center gap-1.5 flex-wrap justify-end">
                      {(pendingTransfersByBranchAndCategory[selectedBranch.id]?.vehicle || 0) > 0 && (
                        <span className="text-[10px] font-extrabold px-2.5 py-1 rounded-full bg-amber-400 text-slate-950 border border-amber-500 animate-pulse">
                          {pendingTransfersByBranchAndCategory[selectedBranch.id]?.vehicle} Receive Goods
                        </span>
                      )}
                      <span className="text-[10px] font-bold px-2.5 py-1 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-300">
                        Full Register Active
                      </span>
                    </div>
                  </div>

                  <div className="mt-4">
                    <h3 className="text-lg font-black text-slate-900 group-hover:text-emerald-700 transition-colors flex items-center gap-2">
                      <span>Vehicle Stock</span>
                      <ArrowRight className="w-4 h-4 text-emerald-600 group-hover:translate-x-1 transition-transform" />
                    </h3>
                    <p className="text-xs text-slate-600 mt-1 font-medium leading-relaxed">
                      Daily vehicle spreadsheet with automatic carryover, colour-wise stock breakdown, live inward/outward causes, individual serial tracker, barcode scanner, and WhatsApp dispatch.
                    </p>

                    <div className="mt-3 flex flex-wrap gap-1.5 text-[11px] font-mono text-slate-600">
                      <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Vista</span>
                      <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Glider</span>
                      <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Classic</span>
                      <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Phantom</span>
                      <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Pulse</span>
                      <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Old for Repair</span>
                      <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Service Stock</span>
                    </div>
                  </div>

                  <div className="mt-5 pt-3 border-t border-slate-100 flex items-center justify-between">
                    <span className="text-xs text-slate-500 font-semibold">Location: {selectedBranch.shortName}</span>
                    <button
                      type="button"
                      className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs rounded-lg transition-colors cursor-pointer shadow-xs flex items-center gap-1.5"
                    >
                      <span>Open Vehicle Stock</span>
                      <ArrowRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              )}

              {/* 2. FACTORY COMPONENT CARDS BELOW VEHICLE STOCK (Compact Small Size) */}
              {(visibleCategories.includes('chassis') ||
                visibleCategories.includes('motor') ||
                visibleCategories.includes('controller')) && (
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  {/* CHASSIS STOCK CARD (Small) */}
                  {visibleCategories.includes('chassis') && (
                    <div
                      onClick={() => onSelectBranchAndCategory(selectedBranch.id, 'chassis')}
                      className="group relative p-3.5 rounded-xl border border-slate-200 hover:border-cyan-500 bg-white hover:shadow-md transition-all cursor-pointer flex flex-col justify-between"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="p-2 bg-cyan-50 text-cyan-700 border border-cyan-200 rounded-lg group-hover:bg-cyan-600 group-hover:text-white transition-colors">
                          <Shield className="w-4 h-4" />
                        </div>
                        <div className="flex items-center gap-1 flex-wrap justify-end">
                          {(pendingTransfersByBranchAndCategory[selectedBranch.id]?.chassis || 0) > 0 && (
                            <span className="text-[9px] font-extrabold px-2 py-0.5 rounded-full bg-amber-400 text-slate-950 border border-amber-500 animate-pulse">
                              {pendingTransfersByBranchAndCategory[selectedBranch.id]?.chassis} Receive
                            </span>
                          )}
                          <span className="text-[9px] font-bold px-2 py-0.5 rounded-full bg-cyan-100 text-cyan-900 border border-cyan-200">
                            Component
                          </span>
                        </div>
                      </div>

                      <div className="mt-2.5">
                        <h3 className="text-sm font-black text-slate-900 group-hover:text-cyan-700 transition-colors flex items-center gap-1.5">
                          <span>Chassis Stock</span>
                          <ArrowRight className="w-3.5 h-3.5 text-cyan-600 group-hover:translate-x-0.5 transition-transform" />
                        </h3>
                        <p className="text-[11px] text-slate-500 mt-0.5 leading-snug line-clamp-2">
                          Chassis frames &amp; numbers auto-deducted on assembly.
                        </p>
                      </div>

                      <div className="mt-3 pt-2 border-t border-slate-100 flex items-center justify-end">
                        <button
                          type="button"
                          className="px-2.5 py-1 bg-cyan-600 hover:bg-cyan-700 text-white font-bold text-[11px] rounded-md transition-colors cursor-pointer flex items-center gap-1"
                        >
                          <span>Open Chassis</span>
                          <ArrowRight className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                  )}

                  {/* MOTOR STOCK CARD (Small) */}
                  {visibleCategories.includes('motor') && (
                    <div
                      onClick={() => onSelectBranchAndCategory(selectedBranch.id, 'motor')}
                      className="group relative p-3.5 rounded-xl border border-slate-200 hover:border-purple-500 bg-white hover:shadow-md transition-all cursor-pointer flex flex-col justify-between"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="p-2 bg-purple-50 text-purple-700 border border-purple-200 rounded-lg group-hover:bg-purple-600 group-hover:text-white transition-colors">
                          <Cog className="w-4 h-4" />
                        </div>
                        <div className="flex items-center gap-1 flex-wrap justify-end">
                          {(pendingTransfersByBranchAndCategory[selectedBranch.id]?.motor || 0) > 0 && (
                            <span className="text-[9px] font-extrabold px-2 py-0.5 rounded-full bg-amber-400 text-slate-950 border border-amber-500 animate-pulse">
                              {pendingTransfersByBranchAndCategory[selectedBranch.id]?.motor} Receive
                            </span>
                          )}
                          <span className="text-[9px] font-bold px-2 py-0.5 rounded-full bg-purple-100 text-purple-900 border border-purple-200">
                            Component
                          </span>
                        </div>
                      </div>

                      <div className="mt-2.5">
                        <h3 className="text-sm font-black text-slate-900 group-hover:text-purple-700 transition-colors flex items-center gap-1.5">
                          <span>Motor Stock</span>
                          <ArrowRight className="w-3.5 h-3.5 text-purple-600 group-hover:translate-x-0.5 transition-transform" />
                        </h3>
                        <p className="text-[11px] text-slate-500 mt-0.5 leading-snug line-clamp-2">
                          EV Motors &amp; numbers fitted and auto-deducted on assembly.
                        </p>
                      </div>

                      <div className="mt-3 pt-2 border-t border-slate-100 flex items-center justify-end">
                        <button
                          type="button"
                          className="px-2.5 py-1 bg-purple-600 hover:bg-purple-700 text-white font-bold text-[11px] rounded-md transition-colors cursor-pointer flex items-center gap-1"
                        >
                          <span>Open Motor</span>
                          <ArrowRight className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                  )}

                  {/* CONTROLLER STOCK CARD (Small) */}
                  {visibleCategories.includes('controller') && (
                    <div
                      onClick={() => onSelectBranchAndCategory(selectedBranch.id, 'controller')}
                      className="group relative p-3.5 rounded-xl border border-slate-200 hover:border-orange-500 bg-white hover:shadow-md transition-all cursor-pointer flex flex-col justify-between"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="p-2 bg-orange-50 text-orange-700 border border-orange-200 rounded-lg group-hover:bg-orange-600 group-hover:text-white transition-colors">
                          <Cpu className="w-4 h-4" />
                        </div>
                        <div className="flex items-center gap-1 flex-wrap justify-end">
                          {(pendingTransfersByBranchAndCategory[selectedBranch.id]?.controller || 0) > 0 && (
                            <span className="text-[9px] font-extrabold px-2 py-0.5 rounded-full bg-amber-400 text-slate-950 border border-amber-500 animate-pulse">
                              {pendingTransfersByBranchAndCategory[selectedBranch.id]?.controller} Receive
                            </span>
                          )}
                          <span className="text-[9px] font-bold px-2 py-0.5 rounded-full bg-orange-100 text-orange-900 border border-orange-200">
                            Component
                          </span>
                        </div>
                      </div>

                      <div className="mt-2.5">
                        <h3 className="text-sm font-black text-slate-900 group-hover:text-orange-700 transition-colors flex items-center gap-1.5">
                          <span>Controller Stock</span>
                          <ArrowRight className="w-3.5 h-3.5 text-orange-600 group-hover:translate-x-0.5 transition-transform" />
                        </h3>
                        <p className="text-[11px] text-slate-500 mt-0.5 leading-snug line-clamp-2">
                          Motor Controllers paired &amp; auto-deducted on assembly.
                        </p>
                      </div>

                      <div className="mt-3 pt-2 border-t border-slate-100 flex items-center justify-end">
                        <button
                          type="button"
                          className="px-2.5 py-1 bg-orange-600 hover:bg-orange-700 text-white font-bold text-[11px] rounded-md transition-colors cursor-pointer flex items-center gap-1"
                        >
                          <span>Open Controller</span>
                          <ArrowRight className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* 3. BATTERY & CHARGER STOCK CARDS AT THE BOTTOM */}
              {(visibleCategories.includes('battery') || visibleCategories.includes('charger')) && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
                  {/* BATTERY STOCK CARD */}
                  {visibleCategories.includes('battery') && (
                    <div
                      onClick={() => onSelectBranchAndCategory(selectedBranch.id, 'battery')}
                      className="group relative p-6 rounded-2xl border-2 border-slate-200 hover:border-blue-500 bg-white hover:shadow-xl transition-all cursor-pointer flex flex-col justify-between"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="p-3.5 bg-blue-50 text-blue-600 border border-blue-200 rounded-xl group-hover:bg-blue-600 group-hover:text-white transition-colors">
                          <BatteryCharging className="w-8 h-8" />
                        </div>
                        <div className="flex items-center gap-1.5 flex-wrap justify-end">
                          {(pendingTransfersByBranchAndCategory[selectedBranch.id]?.battery || 0) > 0 && (
                            <span className="text-[10px] font-extrabold px-2.5 py-1 rounded-full bg-amber-400 text-slate-950 border border-amber-500 animate-pulse">
                              {pendingTransfersByBranchAndCategory[selectedBranch.id]?.battery} Receive Goods
                            </span>
                          )}
                          <span className="text-[10px] font-bold px-2.5 py-1 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-300">
                            Full Register Active
                          </span>
                        </div>
                      </div>

                      <div className="mt-4">
                        <h3 className="text-lg font-black text-slate-900 group-hover:text-blue-600 transition-colors flex items-center gap-2">
                          <span>Battery Stock</span>
                          <ArrowRight className="w-4 h-4 text-blue-600 group-hover:translate-x-1 transition-transform" />
                        </h3>
                        <p className="text-xs text-slate-600 mt-1 font-medium leading-relaxed">
                          Daily battery spreadsheet with automatic carryover, live inward/outward causes, individual serial tracker, ZXing barcode scanner, and automated WhatsApp dispatch.
                        </p>

                        <div className="mt-4 flex flex-wrap gap-1.5 text-[11px] font-mono text-slate-600">
                          <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">60×24 OLD</span>
                          <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">60×24 FLAT</span>
                          <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">60×30</span>
                          <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">60×36</span>
                          <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Old for Repair</span>
                          <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Service Stock</span>
                          <span className="px-2 py-0.5 bg-sky-50 text-sky-800 rounded border border-sky-200">Lead Acid Battery</span>
                        </div>
                      </div>

                      <div className="mt-6 pt-3 border-t border-slate-100 flex items-center justify-between">
                        <span className="text-xs text-slate-500 font-semibold">Location: {selectedBranch.shortName}</span>
                        <button
                          type="button"
                          className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white font-bold text-xs rounded-lg transition-colors cursor-pointer shadow-xs flex items-center gap-1.5"
                        >
                          <span>Open Battery Stock</span>
                          <ArrowRight className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  )}

                  {/* CHARGER STOCK CARD */}
                  {visibleCategories.includes('charger') && (
                    <div
                      onClick={() => onSelectBranchAndCategory(selectedBranch.id, 'charger')}
                      className="group relative p-6 rounded-2xl border-2 border-slate-200 hover:border-amber-500 bg-white hover:shadow-xl transition-all cursor-pointer flex flex-col justify-between"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="p-3.5 bg-amber-50 text-amber-600 border border-amber-200 rounded-xl group-hover:bg-amber-600 group-hover:text-white transition-colors">
                          <Zap className="w-8 h-8" />
                        </div>
                        <div className="flex items-center gap-1.5 flex-wrap justify-end">
                          {(pendingTransfersByBranchAndCategory[selectedBranch.id]?.charger || 0) > 0 && (
                            <span className="text-[10px] font-extrabold px-2.5 py-1 rounded-full bg-amber-400 text-slate-950 border border-amber-500 animate-pulse">
                              {pendingTransfersByBranchAndCategory[selectedBranch.id]?.charger} Receive Goods
                            </span>
                          )}
                          <span className="text-[10px] font-bold px-2.5 py-1 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-300">
                            Full Register Active
                          </span>
                        </div>
                      </div>

                      <div className="mt-4">
                        <h3 className="text-lg font-black text-slate-900 group-hover:text-amber-600 transition-colors flex items-center gap-2">
                          <span>Charger Stock</span>
                          <ArrowRight className="w-4 h-4 text-amber-600 group-hover:translate-x-1 transition-transform" />
                        </h3>
                        <p className="text-xs text-slate-600 mt-1 font-medium leading-relaxed">
                          Daily charger spreadsheet with automatic carryover, live inward/outward causes, individual serial tracker, ZXing barcode scanner, and automated WhatsApp dispatch.
                        </p>

                        <div className="mt-4 flex flex-wrap gap-1.5 text-[11px] font-mono text-slate-600">
                          <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">48V 3AH</span>
                          <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">48V 6AH</span>
                          <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">60V 3AH</span>
                          <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">67V 6AH</span>
                          <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">69V 6AH</span>
                          <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">72V 3AH</span>
                          <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Old for Repair</span>
                          <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Service Stock</span>
                        </div>
                      </div>

                      <div className="mt-6 pt-3 border-t border-slate-100 flex items-center justify-between">
                        <span className="text-xs text-slate-500 font-semibold">Location: {selectedBranch.shortName}</span>
                        <button
                          type="button"
                          className="px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white font-bold text-xs rounded-lg transition-colors cursor-pointer shadow-xs flex items-center gap-1.5"
                        >
                          <span>Open Charger Stock</span>
                          <ArrowRight className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div
              className={`grid grid-cols-1 gap-5 ${
                visibleCategories.length === 1
                  ? 'md:grid-cols-1 max-w-xl'
                  : visibleCategories.length === 2
                  ? 'md:grid-cols-2'
                  : 'md:grid-cols-3'
              }`}
            >
              {/* 1. BATTERY STOCK CARD (Opens our verified full register!) */}
              {visibleCategories.includes('battery') && (
              <div
                onClick={() => onSelectBranchAndCategory(selectedBranch.id, 'battery')}
                className="group relative p-6 rounded-2xl border-2 border-slate-200 hover:border-blue-500 bg-white hover:shadow-xl transition-all cursor-pointer flex flex-col justify-between"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="p-3.5 bg-blue-50 text-blue-600 border border-blue-200 rounded-xl group-hover:bg-blue-600 group-hover:text-white transition-colors">
                    <BatteryCharging className="w-8 h-8" />
                  </div>
                  <div className="flex items-center gap-1.5 flex-wrap justify-end">
                    {(pendingTransfersByBranchAndCategory[selectedBranch.id]?.battery || 0) > 0 && (
                      <span className="text-[10px] font-extrabold px-2.5 py-1 rounded-full bg-amber-400 text-slate-950 border border-amber-500 animate-pulse">
                        {pendingTransfersByBranchAndCategory[selectedBranch.id]?.battery} Receive Goods
                      </span>
                    )}
                    <span className="text-[10px] font-bold px-2.5 py-1 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-300">
                      Full Register Active
                    </span>
                  </div>
                </div>

                <div className="mt-4">
                  <h3 className="text-lg font-black text-slate-900 group-hover:text-blue-600 transition-colors flex items-center gap-2">
                    <span>Battery Stock</span>
                    <ArrowRight className="w-4 h-4 text-blue-600 group-hover:translate-x-1 transition-transform" />
                  </h3>
                  <p className="text-xs text-slate-600 mt-1 font-medium leading-relaxed">
                    Daily battery spreadsheet with automatic carryover, live inward/outward causes, individual serial tracker, ZXing barcode scanner, and automated WhatsApp dispatch.
                  </p>

                  <div className="mt-4 flex flex-wrap gap-1.5 text-[11px] font-mono text-slate-600">
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">60×24 OLD</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">60×24 FLAT</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">60×30</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">60×36</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Old for Repair</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Service Stock</span>
                    <span className="px-2 py-0.5 bg-sky-50 text-sky-800 rounded border border-sky-200">Lead Acid Battery</span>
                  </div>
                </div>

                <div className="mt-6 pt-3 border-t border-slate-100 flex items-center justify-between">
                  <span className="text-xs text-slate-500 font-semibold">Location: {selectedBranch.shortName}</span>
                  <button
                    type="button"
                    className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white font-bold text-xs rounded-lg transition-colors cursor-pointer shadow-xs flex items-center gap-1.5"
                  >
                    <span>Open Battery Stock</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
              )}

              {/* 2. CHARGER STOCK CARD */}
              {visibleCategories.includes('charger') && (
              <div
                onClick={() => onSelectBranchAndCategory(selectedBranch.id, 'charger')}
                className="group relative p-6 rounded-2xl border-2 border-slate-200 hover:border-amber-500 bg-white hover:shadow-xl transition-all cursor-pointer flex flex-col justify-between"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="p-3.5 bg-amber-50 text-amber-600 border border-amber-200 rounded-xl group-hover:bg-amber-600 group-hover:text-white transition-colors">
                    <Zap className="w-8 h-8" />
                  </div>
                  <div className="flex items-center gap-1.5 flex-wrap justify-end">
                    {(pendingTransfersByBranchAndCategory[selectedBranch.id]?.charger || 0) > 0 && (
                      <span className="text-[10px] font-extrabold px-2.5 py-1 rounded-full bg-amber-400 text-slate-950 border border-amber-500 animate-pulse">
                        {pendingTransfersByBranchAndCategory[selectedBranch.id]?.charger} Receive Goods
                      </span>
                    )}
                    <span className="text-[10px] font-bold px-2.5 py-1 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-300">
                      Full Register Active
                    </span>
                  </div>
                </div>

                <div className="mt-4">
                  <h3 className="text-lg font-black text-slate-900 group-hover:text-amber-600 transition-colors flex items-center gap-2">
                    <span>Charger Stock</span>
                    <ArrowRight className="w-4 h-4 text-amber-600 group-hover:translate-x-1 transition-transform" />
                  </h3>
                  <p className="text-xs text-slate-600 mt-1 font-medium leading-relaxed">
                    Daily charger spreadsheet with automatic carryover, live inward/outward causes, individual serial tracker, ZXing barcode scanner, and automated WhatsApp dispatch.
                  </p>

                  <div className="mt-4 flex flex-wrap gap-1.5 text-[11px] font-mono text-slate-600">
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">48V 3AH</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">48V 6AH</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">60V 3AH</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">67V 6AH</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">69V 6AH</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">72V 3AH</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Old for Repair</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Service Stock</span>
                  </div>
                </div>

                <div className="mt-6 pt-3 border-t border-slate-100 flex items-center justify-between">
                  <span className="text-xs text-slate-500 font-semibold">Location: {selectedBranch.shortName}</span>
                  <button
                    type="button"
                    className="px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white font-bold text-xs rounded-lg transition-colors cursor-pointer shadow-xs flex items-center gap-1.5"
                  >
                    <span>Open Charger Stock</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
              )}

              {/* 3. VEHICLE STOCK CARD */}
              {visibleCategories.includes('vehicle') && (
              <div
                onClick={() => onSelectBranchAndCategory(selectedBranch.id, 'vehicle')}
                className="group relative p-6 rounded-2xl border-2 border-slate-200 hover:border-emerald-500 bg-white hover:shadow-xl transition-all cursor-pointer flex flex-col justify-between"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="p-3.5 bg-emerald-50 text-emerald-700 border border-emerald-200 rounded-xl group-hover:bg-emerald-600 group-hover:text-white transition-colors">
                    <Car className="w-8 h-8" />
                  </div>
                  <div className="flex items-center gap-1.5 flex-wrap justify-end">
                    {(pendingTransfersByBranchAndCategory[selectedBranch.id]?.vehicle || 0) > 0 && (
                      <span className="text-[10px] font-extrabold px-2.5 py-1 rounded-full bg-amber-400 text-slate-950 border border-amber-500 animate-pulse">
                        {pendingTransfersByBranchAndCategory[selectedBranch.id]?.vehicle} Receive Goods
                      </span>
                    )}
                    <span className="text-[10px] font-bold px-2.5 py-1 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-300">
                      Full Register Active
                    </span>
                  </div>
                </div>

                <div className="mt-4">
                  <h3 className="text-lg font-black text-slate-900 group-hover:text-emerald-700 transition-colors flex items-center gap-2">
                    <span>Vehicle Stock</span>
                    <ArrowRight className="w-4 h-4 text-emerald-600 group-hover:translate-x-1 transition-transform" />
                  </h3>
                  <p className="text-xs text-slate-600 mt-1 font-medium leading-relaxed">
                    Daily vehicle spreadsheet with automatic carryover, colour-wise stock breakdown, live inward/outward causes, individual serial tracker, barcode scanner, and WhatsApp dispatch.
                  </p>

                  <div className="mt-4 flex flex-wrap gap-1.5 text-[11px] font-mono text-slate-600">
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Vista</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Glider</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Classic</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Phantom</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Pulse</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Old for Repair</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Service Stock</span>
                  </div>
                </div>

                <div className="mt-6 pt-3 border-t border-slate-100 flex items-center justify-between">
                  <span className="text-xs text-slate-500 font-semibold">Location: {selectedBranch.shortName}</span>
                  <button
                    type="button"
                    className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs rounded-lg transition-colors cursor-pointer shadow-xs flex items-center gap-1.5"
                  >
                    <span>Open Vehicle Stock</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
              )}
            </div>
          )}
          </div>
        </div>
      )}
    </div>
  );

  const buildCombinedWhatsAppMessage = (): string => {
    const factoryCats = visibleBranchIdSet.has(FACTORY_BRANCH_ID)
      ? getCategoriesForBranch(FACTORY_BRANCH_ID)
      : [];
    const showFactoryComponents =
      factoryCats.includes('chassis') ||
      factoryCats.includes('motor') ||
      factoryCats.includes('controller');

    const lines: string[] = [
      `📊 *COMBINED STOCK SNAPSHOT — QUANTITY SUMMARY (${visibleBranches.length} BRANCHES)*`,
      `📅 *Report Date:* ${reportDate}`,
      `━━━━━━━━━━━━━━━━━━━━━━━━━`,
      `⚡ *COMBINED TOTAL STOCK:* *${dateScopedCombinedSummary.combined.totalUnits}* units`,
      `  • *Batteries:* *${dateScopedCombinedSummary.combined.batteries}* (Std ${dateScopedCombinedSummary.combined.batteriesStd} | Lead Acid ${dateScopedCombinedSummary.combined.batteriesLeadAcid} | Repair ${dateScopedCombinedSummary.combined.batteriesRepair} | Service ${dateScopedCombinedSummary.combined.batteriesService})`,
      `  • *Chargers:* *${dateScopedCombinedSummary.combined.chargers}*`,
      `  • *Vehicles:* *${dateScopedCombinedSummary.combined.vehicles}*`,
    ];

    if (showFactoryComponents) {
      lines.push(
        `  • *Factory Components:* Chassis *${dateScopedCombinedSummary.combined.chassis}* | Motor *${dateScopedCombinedSummary.combined.motors}* | Controller *${dateScopedCombinedSummary.combined.controllers}*`
      );
    }

    lines.push(``, `🏢 *BRANCH-BY-BRANCH QUANTITIES:*`);
    visibleBranches.forEach((b) => {
      const row = dateScopedCombinedSummary.byBranch[b.id];
      const movParts: string[] = [];
      if (row && row.inwardUnits > 0) movParts.push(`+${row.inwardUnits} In`);
      if (row && row.outwardUnits > 0) movParts.push(`-${row.outwardUnits} Out`);
      const movSuffix = movParts.length > 0 ? ` [${movParts.join(', ')}]` : '';
      lines.push(
        `  • *${b.shortName}:* *${row?.totalUnits ?? 0}* units (Bat: ${row?.batteries ?? 0}, Chg: ${row?.chargers ?? 0}, Veh: ${row?.vehicles ?? 0})${movSuffix}`
      );
    });

    lines.push(
      `━━━━━━━━━━━━━━━━━━━━━━━━━`,
      `📷 *Quantity-only snapshot image ready.*`,
      `⏱ _Generated at: ${getIndianCurrentTime()}_`
    );

    return lines.join('\n');
  };

  const buildCombinedPdfCoverMessage = (): string => {
    const lines: string[] = [
      `📄 *COMBINED STOCK PDF REPORT (QTY + ALL SERIALS)*`,
      `📅 *Report Date:* ${reportDate}`,
      `🏢 *Scope:* ${visibleBranches.length} Branches`,
      `⚡ *Total Closing Stock:* *${dateScopedCombinedSummary.combined.totalUnits}* units (Batteries: ${dateScopedCombinedSummary.combined.batteries}, Chargers: ${dateScopedCombinedSummary.combined.chargers}, Vehicles: ${dateScopedCombinedSummary.combined.vehicles})`,
      ``,
      `📎 _Please find the attached PDF report containing full model/branch quantities, date movements, and all present serial numbers as of ${reportDate}._`,
    ];
    return lines.join('\n');
  };

  const buildBranchWhatsAppMessage = (): string => {
    const lines: string[] = [
      `📊 *BRANCH STOCK SNAPSHOT — ${selectedBranch.name}*`,
      `📅 *Report Date:* ${reportDate}`,
      `━━━━━━━━━━━━━━━━━━━━━━━━━`,
      `⚡ *TOTAL STOCK IN ${selectedBranch.shortName.toUpperCase()}:* *${selectedBranchInsights.totalUnits}* units`,
    ];

    selectedBranchInsights.primaryList.forEach((catData) => {
      const catLabel = getCategoryMeta(catData.category).label;
      const moveNote =
        catData.inwardTotal > 0 || catData.outwardTotal > 0
          ? ` _(Open: ${catData.openingTotal} | +${catData.inwardTotal} In | -${catData.outwardTotal} Out)_`
          : '';
      lines.push(``, `📦 *${catLabel.toUpperCase()}:* *${catData.totalClosing}* units${moveNote}`);
      const nonZeroModels = catData.models.filter((m) => m.closing > 0);
      if (nonZeroModels.length > 0) {
        nonZeroModels.forEach((m) => {
          const colours =
            catData.category === 'vehicle' ? catData.colourByModel[m.id] || [] : [];
          const colourText =
            colours.length > 0
              ? ` (${colours.map((c) => `${c.colour}: ${c.count}`).join(', ')})`
              : '';
          lines.push(`  • *${m.name}:* *${m.closing}*${colourText}`);
        });
      }
      if (catData.repairClosing > 0) {
        lines.push(
          `  • *${getSpecialModelLabel('repair', catData.category, 'short')}:* *${catData.repairClosing}*`
        );
      }
      if (catData.serviceClosing > 0) {
        lines.push(
          `  • *${getSpecialModelLabel('service', catData.category, 'short')}:* *${catData.serviceClosing}*`
        );
      }
      if (catData.category === 'battery' && catData.leadAcidClosing > 0) {
        lines.push(
          `  • *${getSpecialModelLabel(LEAD_ACID_BATTERY_COL_ID, 'battery', 'short')}:* *${catData.leadAcidClosing}*`
        );
      }
    });

    if (
      selectedBranch.id === FACTORY_BRANCH_ID &&
      (selectedBranchInsights.chassis ||
        selectedBranchInsights.motor ||
        selectedBranchInsights.controller)
    ) {
      lines.push(``, `🏭 *FACTORY COMPONENTS:*`);
      if (selectedBranchInsights.chassis) {
        lines.push(`  • *Chassis:* *${selectedBranchInsights.chassis.totalClosing}*`);
      }
      if (selectedBranchInsights.motor) {
        lines.push(`  • *Motor:* *${selectedBranchInsights.motor.totalClosing}*`);
      }
      if (selectedBranchInsights.controller) {
        lines.push(`  • *Controller:* *${selectedBranchInsights.controller.totalClosing}*`);
      }
    }

    lines.push(
      `━━━━━━━━━━━━━━━━━━━━━━━━━`,
      `📷 *Quantity-only snapshot image ready.*`,
      `⏱ _Generated at: ${getIndianCurrentTime()}_`
    );

    return lines.join('\n');
  };

  const buildBranchPdfCoverMessage = (): string => {
    const summaryParts = selectedBranchInsights.primaryList.map(
      (c) => `${getCategoryMeta(c.category).label}: ${c.totalClosing}`
    );
    const lines: string[] = [
      `📄 *BRANCH STOCK PDF REPORT — ${selectedBranch.name}*`,
      `📅 *Report Date:* ${reportDate}`,
      `⚡ *Total Closing Stock:* *${selectedBranchInsights.totalUnits}* units${summaryParts.length > 0 ? ` (${summaryParts.join(', ')})` : ''}`,
      ``,
      `📎 _Please find the attached PDF report containing full quantities, date movements, and all serial numbers for ${selectedBranch.shortName} as of ${reportDate}._`,
    ];
    return lines.join('\n');
  };

  const whatsAppModal =
    whatsAppReportScope === 'combined' ? (
      <PortalWhatsAppModal
        isOpen={true}
        onClose={() => setWhatsAppReportScope(null)}
        title="Combined Stock Report — WhatsApp Dispatch"
        subtitle={`All ${visibleBranches.length} accessible branches · Total: ${dateScopedCombinedSummary.combined.totalUnits} units`}
        initialMode={whatsAppInitialMode}
        reportDate={reportDate}
        pdfScope="combined"
        pdfCategories={
          allowedCategories && allowedCategories.length > 0
            ? allowedCategories
            : ALL_FACTORY_CATEGORIES
        }
        initialMessage={buildCombinedWhatsAppMessage()}
        pdfCoverMessage={buildCombinedPdfCoverMessage()}
        downloadFilename={`Combined_Stock_Snapshot_${reportDate}.png`}
        teamMembers={teamMembers}
        captureNodeRef={combinedSectionRef}
      />
    ) : whatsAppReportScope === 'branch' ? (
      <PortalWhatsAppModal
        isOpen={true}
        onClose={() => setWhatsAppReportScope(null)}
        title={`${selectedBranch.shortName} Stock Report — WhatsApp Dispatch`}
        subtitle={`${selectedBranch.name} · Total: ${selectedBranchInsights.totalUnits} units`}
        initialMode={whatsAppInitialMode}
        reportDate={reportDate}
        pdfScope="branch"
        pdfBranchId={selectedBranch.id}
        pdfCategories={visibleCategories}
        initialMessage={buildBranchWhatsAppMessage()}
        pdfCoverMessage={buildBranchPdfCoverMessage()}
        downloadFilename={`${selectedBranch.shortName.replace(/\s+/g, '_')}_Stock_Snapshot_${reportDate}.png`}
        teamMembers={teamMembers}
        captureNodeRef={branchSectionRef}
      />
    ) : null;

  const detailModal = selectedDetailCategory ? (
    <DashboardDetailModal
      isOpen={Boolean(selectedDetailCategory)}
      onClose={() => setSelectedDetailCategory(null)}
      category={selectedDetailCategory}
      reportDate={reportDate}
      branches={viewStep === 'categories' ? [selectedBranch] : visibleBranches}
      records={records}
      chargerLedgers={chargerLedgers}
      vehicleLedgers={vehicleLedgers}
      columns={columns}
      chargerColumns={chargerColumns}
      vehicleColumns={vehicleColumns}
    />
  ) : null;

  if (isModal) {
    return (
      <>
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-slate-950/80 backdrop-blur-xs overflow-y-auto">
          <div className="bg-slate-50 rounded-2xl shadow-2xl border border-slate-300 w-full max-w-4xl max-h-[92vh] overflow-y-auto overscroll-contain my-auto p-4 sm:p-6 relative">
            {onClose && (
              <button
                onClick={onClose}
                className="absolute top-4 right-4 p-2 rounded-lg text-slate-400 hover:text-slate-800 bg-white border border-slate-200 shadow-xs cursor-pointer z-20"
                title="Close Portal"
              >
                ✕
              </button>
            )}
            {content}
          </div>
        </div>
        {detailModal}
        {whatsAppModal}
      </>
    );
  }

  return (
    <>
      <div className="py-2">{content}</div>
      {detailModal}
      {whatsAppModal}
    </>
  );
};
