// CSV (RFC 4180): comma-separated, CRLF line ends, fields quoted when they need it.

/**
 * One cell. Null and undefined are empty, objects and arrays their JSON. A string a spreadsheet
 * would run as a formula (it starts with =, +, -, @, tab or carriage return) gets a leading `'`,
 * since Submissions come from anyone on the web.
 */
const cell = (value: unknown): string => {
  if (value === null || value === undefined) return ""
  let text = typeof value === "string" ? value : typeof value === "object" ? JSON.stringify(value) : String(value)
  if (typeof value === "string" && /^[=+\-@\t\r]/.test(text)) text = `'${text}`
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

/** A header row then one row per record, each line ending in CRLF. */
export const toCsv = (header: ReadonlyArray<string>, rows: ReadonlyArray<ReadonlyArray<unknown>>): string =>
  [header, ...rows].map((row) => row.map(cell).join(",") + "\r\n").join("")
