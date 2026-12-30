/**
 * The API for pipe packages (`@pulpfixer/pipe-<name>`): `excelSource` and `excelSink` declare an `.xlsx`
 * workbook as an input or an output (see `@pulpfixer/plugin-io/api` for `definePipes` and the chain helpers).
 */
export {
  excelAdapter,
  excelSource,
  excelSink,
  listSheets,
  openWorkbook,
  ExcelError,
  EXCEL_MODES,
  type ExcelConfig,
  type ExcelMode,
  type ExcelSinkConfig,
  type ExcelSourceConfig,
  type SheetSummary,
} from './adapter.js';
