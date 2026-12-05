function timestamp(): string {
  return new Date().toISOString();
}

export function logInfo(scope: string, message: string): void {
  console.log(`[${timestamp()}] [INFO] [${scope}] ${message}`);
}

export function logWarn(scope: string, message: string): void {
  console.warn(`[${timestamp()}] [WARN] [${scope}] ${message}`);
}

export function logError(scope: string, message: string, err?: unknown): void {
  const detail = err instanceof Error ? ` (${err.message})` : err ? ` (${String(err)})` : '';
  console.error(`[${timestamp()}] [ERROR] [${scope}] ${message}${detail}`);
}
