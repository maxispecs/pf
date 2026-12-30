/** A problem with an Excel workbook or its configuration. */
export class ExcelError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExcelError';
  }
}

export const errnoCode = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | null)?.code;

export const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
