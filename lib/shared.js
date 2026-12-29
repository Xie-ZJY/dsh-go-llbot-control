import { readFileSync, readdirSync } from 'node:fs'

export function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

export function listDir(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

export function opError(code, detail) {
  const error = new Error(detail || code)
  error.code = code
  if (detail) error.detail = String(detail)
  return error
}
