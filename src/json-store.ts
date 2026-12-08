/** Shared atomic owner-only (0600) JSON file persistence for machine-local bridge preferences. */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export async function writePrivateJson(home: string, name: string, data: unknown): Promise<void> {
  await mkdir(home, { recursive: true, mode: 0o700 })
  const temp = join(home, `.${name}.${randomUUID()}.tmp`)
  try {
    await writeFile(temp, `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
    await rename(temp, join(home, name))
  } finally {
    await rm(temp, { force: true })
  }
}

export interface JsonStoreOptions<T> {
  readonly filename: string
  readonly defaults: () => T
  readonly parse: (raw: unknown) => T
  readonly repairHint: string
}

export interface JsonStore<T> {
  path(home: string): string
  read(home: string): Promise<T>
  write(home: string, raw: unknown): Promise<T>
  patch(home: string, rawPatch: unknown, merge: (patch: unknown, current: T) => T): Promise<T>
}

export function createJsonStore<T>(options: JsonStoreOptions<T>): JsonStore<T> {
  const path = (home: string): string => join(home, options.filename)

  const read = async (home: string): Promise<T> => {
    try {
      return options.parse(JSON.parse(await readFile(path(home), 'utf8')))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return options.defaults()
      throw new Error(options.repairHint, { cause: error })
    }
  }

  const write = async (home: string, raw: unknown): Promise<T> => {
    const parsed = options.parse(raw)
    await writePrivateJson(home, options.filename, parsed)
    return parsed
  }

  const patch = async (
    home: string,
    rawPatch: unknown,
    merge: (patchValue: unknown, current: T) => T,
  ): Promise<T> => {
    const current = await read(home).catch(() => options.defaults())
    const next = merge(rawPatch, current)
    await writePrivateJson(home, options.filename, next)
    return next
  }

  return { path, read, write, patch }
}
