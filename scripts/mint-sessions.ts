/**
 * Mints X search sessions (`authToken` + `ct0`) for the account pool.
 *
 * The pool in `lib/xsearch.ts` only ever needs that cookie pair, one entry per
 * account in `accounts.local.json`, but X will not hand the pair to a plain
 * HTTP client: the login POST answers Cloudflare's bot check with a 403 from a
 * datacenter IP, and even from a clean one the flow can throw an Arkose
 * challenge, an unfamiliar-device email code, or "temporarily limited your
 * login". So this drives a real Chrome window instead, one throwaway profile
 * per account, and stops to ask when X wants something only a person can give.
 *
 * Run it on the machine where the accounts were made, not in a datacenter:
 *
 *   bun scripts/mint-sessions.ts accounts.csv
 *   bun scripts/mint-sessions.ts accounts.csv --only somehandle
 *
 * The CSV takes `handle,password[,email[,totpSecret]]`. G2G's account export
 * also works as-is (its "User ID / Email Address" and "Password" columns are
 * read by name). Verified sessions are appended to `accounts.local.json`, so a
 * later `bun run dev` picks them up. The `totpSecret` is the `otpauth://` URI or
 * bare base32 string, not a six-digit code; without one, this asks for codes.
 * `--ask-file <path>` takes that input as lines in a file instead of a prompt,
 * which is how an agent supervises a run; `--only a,b` limits the run.
 *
 * X limits logins per IP, so the run pauses between accounts and reports the
 * ones it could not finish. Re-run it with `--only` after an hour for those;
 * profiles and minted sessions are kept, and an account already in the output
 * is skipped.
 */
import { createHmac, randomInt } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { chromium, type BrowserContext, type Page } from 'playwright-core'
import { Scraper, SearchMode } from '@the-convocation/twitter-scraper'

const ROOT = resolve(import.meta.dirname, '..')
const OUT = join(ROOT, 'accounts.local.json')
const PROFILES = join(ROOT, '.amp', 'accounts')
/** The pool's own shape, so this writes what `lib/xsearch.ts` reads. */
interface Minted {
  id: string
  authToken: string
  ct0: string
}
interface Account {
  handle: string
  password: string
  email?: string
  totpSecret?: string
}

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

function base32(input: string): Buffer {
  let bits = 0
  let value = 0
  const bytes: number[] = []
  for (const char of input.replace(/=+$/, '').toUpperCase()) {
    const index = B32.indexOf(char)
    if (index < 0) continue
    value = (value << 5) | index
    bits += 5
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  return Buffer.from(bytes)
}

/** Six-digit TOTP for a base32 secret or an `otpauth://` URI. */
export function totp(secret: string, at = Date.now()): string {
  const bare = secret.startsWith('otpauth://') ? (new URL(secret).searchParams.get('secret') ?? '') : secret
  const key = base32(bare)
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)))
  const digest = createHmac('sha1', key).update(counter).digest()
  const offset = digest[digest.length - 1]! & 0x0f
  const code = (digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000
  return String(code).padStart(6, '0')
}

function clean(field: string | undefined): string {
  return (field ?? '').trim().replace(/^'(.*)'$/, '$1').replace(/^'+/, '').trim()
}

/** Positional `handle,password[,email[,totpSecret]]`, or G2G's header row. */
export function parseAccounts(csv: string): Account[] {
  const rows = csv
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => line.split(','))
  const header = rows[0]?.map((cell) => cell.trim().toLowerCase()) ?? []
  const byName = header.some((cell) => cell === 'password')
  const column = (names: string[], fallback: number) => {
    if (!byName) return fallback
    const index = header.findIndex((cell) => names.includes(cell))
    return index < 0 ? -1 : index
  }
  const handleAt = column(['user id / email address', 'handle', 'username', 'email'], 0)
  const passwordAt = column(['password'], 1)
  const emailAt = column(['email address', 'email'], -1)
  const secretAt = column(['totp', 'totpsecret', '2fa secret'], -1)
  const body = byName ? rows.slice(1) : rows

  return body.flatMap((row) => {
    const handle = clean(row[handleAt])
    const password = clean(row[passwordAt])
    if (!handle || !password) return []
    const email = clean(row[emailAt])
    const totpSecret = clean(row[secretAt])
    return [{ handle, password, email: email || undefined, totpSecret: totpSecret || undefined }]
  })
}

function readMinted(): Minted[] {
  if (!existsSync(OUT)) return []
  try {
    return JSON.parse(readFileSync(OUT, 'utf8')) as Minted[]
  } catch {
    throw new Error(`${OUT} is not valid JSON; fix or delete it before minting.`)
  }
}

async function cookies(context: BrowserContext): Promise<Minted | undefined> {
  const jar = await context.cookies('https://x.com')
  const authToken = jar.find((cookie) => cookie.name === 'auth_token')?.value
  const ct0 = jar.find((cookie) => cookie.name === 'ct0')?.value
  return authToken && ct0 ? { id: '', authToken, ct0 } : undefined
}

/** Does the pair actually search? The provider answers with real posts. */
async function verify(session: Minted): Promise<string | undefined> {
  const scraper = new Scraper()
  try {
    await scraper.setCookies([`auth_token=${session.authToken}; Domain=.x.com; Path=/; Secure`, `ct0=${session.ct0}; Domain=.x.com; Path=/; Secure`])
    await scraper.fetchSearchTweets('markdown', 5, SearchMode.Latest)
    return undefined
  } catch (error) {
    return (error as Error).message.slice(0, 200)
  }
}

type Step = 'identifier' | 'password' | 'code' | 'confirm' | 'captcha' | 'limited' | 'wrong' | 'settled'

const IDENTIFIER = 'input[name=username_or_email]:enabled, input[name=username]:enabled'
const PASSWORD = 'input[name=password]:enabled'
const CODE = 'input[name=text]:enabled, input[data-testid=ocfEnterTextTextInput]:enabled'

/** What the login page is asking for right now. */
async function step(page: Page): Promise<Step> {
  const needs = (selector: string) => page.locator(selector).first().isVisible().catch(() => false)
  const text = await page.locator('body').innerText().catch(() => '')
  if (/temporarily limited your login/i.test(text)) return 'limited'
  if (/could not log you in|something went wrong/i.test(text)) return 'wrong'
  if (await needs(PASSWORD)) return 'password'
  if (await needs(IDENTIFIER)) return 'identifier'
  if (/confirm your (email|phone)|enter your (email|phone)/i.test(text) && (await needs(CODE))) return 'confirm'
  if (/verification code/i.test(text) && (await needs(CODE))) return 'code'
  if (await needs('iframe[src*=arkose], iframe[src*=hcaptcha], iframe[title*=captcha i]')) return 'captcha'
  return 'settled'
}

async function wait(page: Page, done: () => Promise<boolean>, timeoutMs = 120_000): Promise<Step> {
  const until = Date.now() + timeoutMs
  let settledSince = 0
  while (Date.now() < until) {
    if (page.isClosed()) throw new Error('the window was closed')
    const found = await step(page)
    if (found === 'limited' || found === 'wrong') return found
    if (found === 'settled') {
      if (await done()) return found
      settledSince ||= Date.now()
      if (Date.now() - settledSince > 15_000) return found
    } else settledSince = 0
    await page.waitForTimeout(1_000)
  }
  return 'settled'
}

/**
 * A real Chrome beats bundled Chromium for X's fingerprint checks, so try the
 * installed browsers first and only fall back to Playwright's own download.
 */
async function launch(profileDir: string): Promise<BrowserContext> {
  const options = {
    headless: false,
    locale: 'en-US',
    timezoneId: 'Europe/Warsaw',
    viewport: { width: 1180, height: 820 },
    args: ['--disable-blink-features=AutomationControlled'],
  }
  const problems: string[] = []
  if (process.env.MINT_BROWSER) {
    return chromium.launchPersistentContext(profileDir, { ...options, executablePath: process.env.MINT_BROWSER })
  }
  for (const channel of ['chrome', 'msedge', 'chromium'] as const) {
    try {
      return await chromium.launchPersistentContext(profileDir, { ...options, channel })
    } catch (error) {
      problems.push(`${channel}: ${(error as Error).message.split('\n')[0]}`)
    }
  }
  throw new Error(`No browser to drive.\n${problems.join('\n')}\nInstall Chrome, or run: bunx playwright install chromium`)
}

/** Answers arrive as lines in a file, so a supervising agent can drive a run. */
function fileAsker(path: string) {
  return async (question: string): Promise<string> => {
    console.log(question)
    const until = Date.now() + 15 * 60_000
    while (Date.now() < until) {
      const lines = existsSync(path) ? readFileSync(path, 'utf8').split('\n') : []
      const line = lines.find((entry) => entry.trim())
      if (line) {
        writeFileSync(path, lines.filter((entry) => entry !== line).join('\n'))
        return line.trim()
      }
      await new Promise((done) => setTimeout(done, 1_000))
    }
    throw new Error(`no answer appeared in ${path}`)
  }
}

/** X rate-limits logins per IP for a few minutes; a second try usually passes. */
class Limited extends Error {}

async function type(page: Page, selector: string, text: string) {
  const field = page.locator(selector).first()
  await field.click()
  await field.pressSequentially(text, { delay: 35 })
}

async function signIn(page: Page, context: BrowserContext, account: Account, ask: (question: string) => Promise<string>): Promise<Minted> {
  const existing = await cookies(context)
  if (existing) {
    await page.goto('https://x.com/home', { waitUntil: 'domcontentloaded' }).catch(() => {})
    return { ...existing, id: account.handle }
  }

  await page.goto('https://x.com/', { waitUntil: 'domcontentloaded' })
  await type(page, IDENTIFIER, account.handle)
  await page.locator(IDENTIFIER).first().press('Enter')

  for (let round = 0; round < 12; round += 1) {
    const current = await wait(page, async () => Boolean(await cookies(context)))
    console.log(`  ${current}`)
    if (current === 'limited') throw new Limited('X is temporarily limiting logins from this IP')
    if (current === 'wrong') throw new Error('X refused the login (bad password, or a challenge it did not show).')
    if (current === 'settled') {
      const done = await cookies(context)
      if (done) return { ...done, id: account.handle }
      continue
    }
    if (current === 'identifier') {
      await type(page, IDENTIFIER, account.email ?? account.handle)
      await page.locator(IDENTIFIER).first().press('Enter')
      // Some variants only submit on the Continue control, not on Enter.
      await page.waitForTimeout(8_000)
      if ((await step(page)) === 'identifier') await page.getByText('Continue', { exact: true }).last().click().catch(() => {})
    }
    if (current === 'password') {
      await type(page, PASSWORD, account.password)
      await page.locator(PASSWORD).first().press('Enter')
    }
    if (current === 'code') {
      const code = account.totpSecret ? totp(account.totpSecret) : await ask(`Code for ${account.handle} (from the authenticator app or the email): `)
      await type(page, CODE, code.trim())
      await page.locator(CODE).first().press('Enter')
    }
    if (current === 'confirm') {
      const value = account.email ?? (await ask(`X wants to confirm this account. Email or phone for ${account.handle}: `))
      await type(page, CODE, value.trim())
      await page.locator(CODE).first().press('Enter')
    }
    if (current === 'captcha') {
      await ask(`Solve the challenge in the browser window for ${account.handle}, then press Enter: `)
    }
  }
  throw new Error('the flow did not settle into a session')
}

async function mint(account: Account, ask: (question: string) => Promise<string>): Promise<Minted> {
  mkdirSync(PROFILES, { recursive: true })
  const context = await launch(join(PROFILES, account.handle.toLowerCase()))
  try {
    const page = context.pages()[0] ?? (await context.newPage())
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await signIn(page, context, account, ask)
      } catch (error) {
        if (!(error instanceof Limited)) throw error
        if (attempt === 3) throw new Error('X kept limiting logins from this IP across three tries (about 30 minutes).')
        console.log(`  ${(error as Error).message}; waiting 10 minutes, try ${attempt + 1} of 3`)
        await page.waitForTimeout(10 * 60_000)
      }
    }
  } finally {
    await context.close()
  }
}

async function main() {
  const args = process.argv.slice(2)
  const file = args.find((arg) => !arg.startsWith('--') && args[args.indexOf(arg) - 1] !== '--only' && args[args.indexOf(arg) - 1] !== '--ask-file')
  if (!file) throw new Error('Usage: bun scripts/mint-sessions.ts accounts.csv [--only a,b] [--ask-file path] [--dry-run]')
  const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
  const askFile = flag('--ask-file')
  const only = flag('--only')?.split(',').map((handle) => handle.trim().toLowerCase())

  const accounts = parseAccounts(readFileSync(resolve(file), 'utf8')).filter(
    (account) => !only || only.includes(account.handle.toLowerCase()),
  )
  if (!accounts.length) throw new Error(`No accounts parsed from ${file}.`)

  const minted = readMinted()
  const known = new Set(minted.map((session) => session.id.toLowerCase()))
  const pending = accounts.filter((account) => !known.has(account.handle.toLowerCase()))
  console.log(`${pending.length} to mint, ${accounts.length - pending.length} already in accounts.local.json.`)
  if (args.includes('--dry-run')) {
    for (const account of pending) console.log(`  ${account.handle}${account.email ? ` (${account.email})` : ''}${account.totpSecret ? ' +totp' : ''}`)
    return
  }

  const terminal = createInterface({ input: process.stdin, output: process.stdout })
  if (askFile) writeFileSync(askFile, '')
  const ask = askFile
    ? fileAsker(askFile)
    : async (question: string) => (await terminal.question(question)).trim()
  const failed: string[] = []

  try {
    for (const [index, account] of pending.entries()) {
      console.log(`\n[${index + 1}/${pending.length}] ${account.handle}`)
      try {
        const session = await mint(account, ask)
        const problem = await verify(session)
        minted.push(session)
        writeFileSync(OUT, `${JSON.stringify(minted, null, 2)}\n`)
        console.log(problem ? `  saved, but the search check failed: ${problem}` : '  saved and searching.')
      } catch (error) {
        failed.push(account.handle)
        console.log(`  failed: ${(error as Error).message}`)
      }
      if (index < pending.length - 1) {
        const pause = randomInt(20, 45)
        console.log(`  waiting ${pause}s before the next account`)
        await new Promise((done) => setTimeout(done, pause * 1_000))
      }
    }
  } finally {
    terminal.close()
  }

  console.log(`\n${minted.length} sessions in accounts.local.json.`)
  if (failed.length) {
    console.log(`Failed: ${failed.join(', ')}\nRe-run later with --only <handle> for each.`)
    process.exitCode = 1
  }
}

if (import.meta.main) await main()
