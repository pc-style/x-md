/**
 * The landing page markup.
 *
 * Kept as a pure string builder with no DOM or CSS imports so the Vite config
 * can render it into `index.html` at build time. Agents and crawlers then read
 * the full page from the raw HTML; `main.ts` only wires up behaviour on top.
 */
import { footerHtml, headerHtml, type ChromeData } from './chrome'
import { DAWN_FALLBACK } from './gradients'

const EXAMPLE_HANDLE = 'trq212'
const EXAMPLE_ID = '2052809885763747935'
const EXAMPLE_PATH = `/${EXAMPLE_HANDLE}/status/${EXAMPLE_ID}`

function converterMenu(id: string, label: string, choices: Record<string, string>) {
  const entries = Object.entries(choices)
  const [value, text] = entries[0]
  return `<button type="button" id="${id}" value="${value}" popovertarget="${id}-menu" aria-haspopup="menu">
    <span class="sr-only">${label}: </span><span>${text}</span>
    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 14 14"><path d="m3 5 4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>
  </button>
  <div popover id="${id}-menu" role="menu" aria-label="${label}">
    ${entries.map(([key, name]) => `<button type="button" role="menuitemradio" tabindex="-1" aria-checked="${key === value}" value="${key}">${name}</button>`).join('')}
  </div>`
}

const SKILL_CMD = 'bunx skills add pc-style/x-md -g -y'
const API_CMD = `curl 'https://mdfromx.com/api/v1/posts?url=https://x.com${EXAMPLE_PATH}'`

/**
 * The bird's flight: the points of one cubic Bézier path that ends at the tip
 * of its tail. The dotted trail is this path, and with motion the bird glides
 * in along it, turning with it, while a mask uncovers the trail behind it
 * (`flight.css`). Compress the approach on phones to keep the dip in view.
 */
const ROUTE = [[-820, 112], [-610, 220], [-480, 4], [-313, 64], [-102, 159], [15, 115]]
const [TAIL_X, TAIL_Y] = ROUTE[ROUTE.length - 1]

/**
 * Where the bird goes when the page scrolls: on from the tail, leaving on the
 * heading it arrived on, over a crest and down past the right of the headline.
 * It sinks about as fast as the page rises, so it stays in the window until
 * it is out of the side of it.
 */
const AWAY = [[TAIL_X, TAIL_Y], [132, 71], [250, 48], [380, 74], [560, 150], [760, 205], [1050, 300], [1500, 330]]

type Flight = { d: string; level: number }

function flight(points: number[][], squeeze: number): Flight {
  const fitted = points.map(([x, y]) => [Math.round(TAIL_X + (x - TAIL_X) * squeeze), y])
  const [start, a, b, c, ...rest] = fitted.map((point) => point.join(' '))
  let d = `M${start}C${a} ${b} ${c}`
  for (let i = 0; i < rest.length; i += 2) d += `S${rest[i]} ${rest[i + 1]}`
  // The heading the route arrives on: turned back by it, the bird ends level.
  const [[fromX, fromY], [toX, toY]] = fitted.slice(-2)
  return { d, level: (-Math.atan2(toY - fromY, toX - fromX) * 180) / Math.PI }
}

/** A dotted trail, under a mask of the same path that CSS can draw along it. */
const trail = (id: string, { d }: Flight, className: string) =>
  `<mask id="${id}" maskUnits="userSpaceOnUse" x="-900" y="-300" width="2700" height="560"><path d="${d}" pathLength="1" stroke="white" stroke-width="5" fill="none"/></mask><path class="trail ${className}" d="${d}" mask="url(#${id})"/>`

const ROUTE_WIDE = flight(ROUTE, 1)
const ROUTE_NARROW = flight(ROUTE, 0.65)
const AWAY_WIDE = flight(AWAY, 1)
const AWAY_NARROW = flight(AWAY, 0.65)

const routeVars = (wide: Flight, narrow: Flight) =>
  `--tail: ${TAIL_X}px ${TAIL_Y}px; --route-wide: path('${wide.d}'); --level-wide: ${wide.level.toFixed(1)}deg; --route-narrow: path('${narrow.d}'); --level-narrow: ${narrow.level.toFixed(1)}deg`

/**
 * The paper bird, drawn at rest. Each wing is a group of its own so it can
 * beat about the fold where it meets the body (`flight.css`). The gradients
 * it fills with are defined once, in the hero's drawing.
 */
const ORIGAMI = `<g class="origami">
            <g class="far-wing">
              <path fill="url(#fold)" d="M77 91 118 7 114 83Z" />
              <path fill="#002ea6" d="m115 64-39 35 35-16Z" />
            </g>
            <path fill="#0582ff" d="m1 110 100-21-31 19Z" />
            <path fill="#0044cf" d="m12 132 49-38 43 3Z" />
            <g class="near-wing">
              <path fill="url(#wing)" d="M44 0 70 104 119 74Z" />
              <path fill="#0054de" d="M44 0 71 104 89 96Z" />
            </g>
            <path fill="url(#fold)" d="m49 119 100-66-42 59Z" />
            <path fill="#052993" d="m49 119 58-7 19-26Z" />
            <path fill="#2386ff" d="m107 112 42-59 8 17Z" />
            <path fill="#004bdf" d="m149 53 31 21-23-4Z" />
          </g>`

/**
 * The closing band ends on the product's name at full size, at dawn.
 * One box per letter of "mdfrom", so `motion.ts` can type them in front of the
 * host, the way the product is used. The markup is the finished name; the
 * canvas fills the letters with live chrome where the browser can mask to text.
 */
const hostMark = `<p class="host-mark" aria-hidden="true"><span class="host-mark-prefix"><canvas class="gradient-canvas host-mark-fill" data-gradient="name"></canvas>${[...'mdfrom']
  .map((letter, i) => `<span style="--i:${i}">${letter}</span>`)
  .join('')}</span><span class="host-mark-caret"></span><span class="host-mark-host">x.com</span></p>`

/**
 * Shared with the FAQPage JSON-LD in `index.html`, which must repeat these
 * strings verbatim: structured data may only describe content the page shows.
 */
export const FAQ: { question: string; answer: string }[] = [
  {
    question: 'Do I need an X or Twitter API key to use x.md?',
    answer:
      'No. You can read public posts without an API key, a developer account or a sign-in.',
  },
  {
    question: 'Does it return whole threads, or only a single post?',
    answer:
      'Whole threads by default. A status URL returns the conversation: parent posts, the author thread numbered in order, and top replies. Add ?thread=off for only the requested post, or ?context=thread to leave out unrelated replies.',
  },
  {
    question: 'Can x.md read private, protected, or deleted posts?',
    answer:
      'No. x.md only returns what X already serves publicly. Protected and private accounts, suspended accounts, and deleted posts are never available, and X Lists and direct messages are not supported.',
  },
  {
    question: 'Is there a rate limit?',
    answer:
      'Yes. Each IP address gets 5 uncached public searches per minute. Photos, Videos, Users and live fallbacks for Latest and Top also share a limit of 10 lookups per IP address every 15 minutes. If you hit a limit, check the Retry-After header before trying again.',
  },
  {
    question: 'Can x.md post, reply, follow, or like on my behalf?',
    answer:
      'No. x.md is strictly read-only. It has no write path to X, never holds your credentials, and cannot act on any account.',
  },
  {
    question: 'What output formats are available?',
    answer:
      'Compact Markdown by default. Add ?full=true for dates and metrics, ?format=obsidian for YAML frontmatter, or ?format=json (or an Accept: application/json header) for structured JSON carrying both the rendered Markdown and the raw post data.',
  },
]

/**
 * Query parameters and headers render as code chips. The
 * visible text stays identical to `FAQ`, so the JSON-LD copy still matches it.
 */
function faqAnswerHtml(answer: string): string {
  return answer.replace(
    /\?[a-z]+=[a-z]+|Accept: application\/json|Retry-After/g,
    (token) => `<code class="code-chip">${token}</code>`,
  )
}

const FAQ_ITEMS = FAQ.map(
  (item) => `<details>
            <summary>${item.question}</summary>
            <p>${faqAnswerHtml(item.answer)}</p>
          </details>`,
).join('\n          ')

const X_MARKUP = `&lt;!DOCTYPE html&gt;&lt;html lang="en" dir="ltr" data-app-env="prod"&gt;&lt;head&gt;&lt;meta charSet="utf-8" nonce="JCApsPM44mDDnid3Yl…"&gt;&lt;meta name="viewport" content="width=device-width…`
export function landingHtml(chrome: ChromeData = {}): string {
  return `
<div class="x-root flight w-full max-w-full overflow-x-clip">
  <a href="#convert" class="skip-link">Skip to converter</a>
  <aside aria-label="Service notice" class="bg-code px-4 py-2.5 text-center text-sm text-balance text-code-ink">
    <strong class="text-code-key">Service disruption.</strong> Search, profile lookups and imports may fail. Please try again later.
  </aside>
  ${headerHtml({ page: 'landing', ...chrome })}

  <main id="top" class="w-full max-w-full overflow-x-clip">
    <section class="flight-hero">
      <svg aria-hidden="true" class="bird" viewBox="0 0 180 140" style="${routeVars(ROUTE_WIDE, ROUTE_NARROW)}; --away-wide: path('${AWAY_WIDE.d}'); --away-narrow: path('${AWAY_NARROW.d}')">
        <defs>
          <linearGradient id="wing" x2=".45" y2="1">
            <stop stop-color="#75cdff" />
            <stop offset="1" stop-color="#0466fb" />
          </linearGradient>
          <linearGradient id="fold" x2="1" y2=".3">
            <stop stop-color="#0639c6" />
            <stop offset="1" stop-color="#008cff" />
          </linearGradient>
        </defs>
        ${trail('trail-wide', ROUTE_WIDE, 'trail-wide')}
        ${trail('trail-narrow', ROUTE_NARROW, 'trail-narrow')}
        ${trail('away-wide', AWAY_WIDE, 'trail-away trail-wide')}
        ${trail('away-narrow', AWAY_NARROW, 'trail-away trail-narrow')}
        <g class="away">
          <g class="glider">
          ${ORIGAMI}
          </g>
        </g>
      </svg>
      <h1 class="hero-h">Tweets are just<br> <span>markdown</span> now.</h1>
      <p class="flight-intro">Swap <strong>x.com</strong> for <strong><span>mdfromx.com</span></strong> to turn any public post,<br> thread or article into Markdown your agent can read.</p>
      <form data-convert-form id="convert" class="convert-shell" action="/api/v1/posts" method="get" target="_blank" rel="noopener noreferrer">
        <input type="hidden" name="thread" value="full" />
        <label for="x-url" class="sr-only">X status URL</label>
        <svg aria-hidden="true" width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
          <path d="M10 7 13 4a5 5 0 0 1 7 7l-3 3M14 17l-3 3a5 5 0 0 1-7-7l3-3M8 16l8-8"/>
        </svg>
        <input id="x-url" data-convert-input type="url" name="url" required inputmode="url" autocomplete="off" spellcheck="false" placeholder="Paste an X link" aria-describedby="convert-note convert-error" />
        <button type="button" class="convert-clear" aria-label="Clear link" hidden>
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16"><path d="M3 3l10 10M13 3 3 13" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
        </button>
        <button type="submit"><span>Open Markdown</span>
          <svg aria-hidden="true" width="19" height="19" viewBox="0 0 20 20"><path d="M2 10h16m-7-7 7 7-7 7" stroke="currentColor" stroke-width="2" fill="none"/></svg>
        </button>
      </form>
      <p id="convert-note" class="sr-only">Opens the converted post in a new tab.</p>
      <div class="convert-tools">
        <button type="button" data-sample="https://x.com${EXAMPLE_PATH}" hidden>Use sample link</button>
        <a class="flight-example" href="#how"><span>See how it works</span> <span aria-hidden="true">↓</span></a>
      </div>
      <div class="convert-tools" data-options hidden>
        ${converterMenu('convert-format', 'Output format', { markdown: 'Markdown', obsidian: 'Obsidian', json: 'JSON' })}
        ${converterMenu('convert-scope', 'Post scope', { full: 'Full thread', off: 'Single post' })}
        <button type="button" data-copy hidden>Copy link</button>
      </div>
      <p id="convert-error" role="alert"></p>
    </section>

    <!-- The same public post, fetched from each host -->
<section id="how" class="mc mc-day">
  <h2 class="sr-only">What your agent sees.</h2>

  <div class="mc-x">
    <div class="mc-sky" aria-hidden="true"><i class="mc-deck"></i><i class="mc-shade"></i></div>
    <p class="mc-cmd"><span>$ curl <b>x.com</b>/${EXAMPLE_HANDLE}/status/</span><wbr>${EXAMPLE_ID}</p>
    <pre class="sr-only">${X_MARKUP}</pre>
    <div class="mc-strata" aria-hidden="true">
      <span style="--s:13px;--o:.34;--x:-6%;--t:70s">${X_MARKUP.repeat(3)}</span>
      <span style="--s:20px;--o:.42;--x:-31%;--t:95s">${X_MARKUP.repeat(3)}</span>
      <span style="--s:30px;--o:.5;--x:-12%;--t:120s">${X_MARKUP.repeat(3)}</span>
    </div>
    <div class="mc-said">
      <small>…hundreds of KB of markup, zero post text…</small>
      <p>JavaScript is not available.</p>
    </div>
    <div class="mc-strata" aria-hidden="true">
      <span style="--s:44px;--o:.3;--x:-57%;--t:150s">${X_MARKUP.repeat(3)}</span>
      <span style="--s:30px;--o:.5;--x:-38%;--t:120s">${X_MARKUP.repeat(3)}</span>
      <span style="--s:20px;--o:.42;--x:-4%;--t:95s">${X_MARKUP.repeat(3)}</span>
      <span style="--s:13px;--o:.34;--x:-22%;--t:70s">${X_MARKUP.repeat(3)}</span>
    </div>
  </div>

  <div class="mc-clear">
    <p class="mc-cmd"><span>$ curl <b><i>mdfromx.com</i></b>/${EXAMPLE_HANDLE}/status/</span><wbr>${EXAMPLE_ID}</p>
    <pre class="mc-out"><b>## Post · 1/11 — Thariq (@trq212)</b>

<b>## Using Claude Code: The Unreasonable Effectiveness of HTML</b>

<i>![cover](https://pbs.twimg.com/…)</i>

Markdown has become the dominant file format used by agents to communicate with us…</pre>
    <p class="mc-links">
      <a href="https://x.com${EXAMPLE_PATH}" target="_blank" rel="noreferrer">View the original post</a>
      <a href="${EXAMPLE_PATH}?thread=full" target="_blank" rel="noreferrer">Read the full Markdown →</a>
    </p>
  </div>

  <div class="mc-wrap mc-keeps">
    <h2 class="mc-h">What the Markdown keeps.</h2>
    <div class="mc-rows">
      <article class="mc-row">
        <div>
          <h3>Threads</h3>
          <p>The full reply chain comes back by default, numbered in order. Add <code>?thread=off</code> when you only want the one post.</p>
        </div>
        <div>
          <a class="mc-req" href="/trq212/status/2104983034152063339" target="_blank" rel="noreferrer">mdfromx.com/trq212/status/2104983034152063339</a>
          <div class="mc-lines">
            <span class="mc-on">## Post · 1/15 — Thariq (@trq212)</span>
            <span>I was on the latent space podcast with Swyx and Vibhu!</span>
            <span class="mc-on">## Thread · 2/15 — Thariq (@trq212)</span>
            <span>2/ Basically all evals are saturated if you look at the transcripts, the models almost always see the correct solution and barely miss it.</span>
            <span class="mc-on">## Thread · 3/15 — Thariq (@trq212)</span>
            <span>3/ The hugging face incident - what happened and why it was such a big update to me</span>
          </div>
        </div>
      </article>
      <article class="mc-row">
        <div>
          <h3>Media</h3>
          <p>Images and video survive as Markdown links instead of disappearing into a player.</p>
        </div>
        <div>
          <a class="mc-req" href="/trq212/status/2107192901537329354?thread=off" target="_blank" rel="noreferrer">mdfromx.com/trq212/status/2107192901537329354?thread=off</a>
          <div class="mc-lines">
            <span>I've been working on a skill that makes better HTML plans in Claude Code.</span>
            <span class="mc-on">&gt; [video](https://video.twimg.com/amplify_video/…/Z9oP5h3b6Si4JJSh.mp4)</span>
            <span class="mc-on">&gt; ![video thumbnail](https://pbs.twimg.com/amplify_video_thumb/…/uRUNrBppYBlJb6eh.jpg)</span>
          </div>
        </div>
      </article>
      <article class="mc-row">
        <div>
          <h3>Quote posts</h3>
          <p>Quoted posts are nested inline where they appear, not dropped or reduced to a bare link.</p>
        </div>
        <div>
          <a class="mc-req" href="/trq212/status/2105849729297055792?thread=off" target="_blank" rel="noreferrer">mdfromx.com/trq212/status/2105849729297055792?thread=off</a>
          <div class="mc-lines">
            <span>This is a personal side project I've been working on! Here's the original post: …</span>
            <span class="mc-on">&gt; **Quoted post**</span>
            <span class="mc-on">&gt; **Thariq** @trq212</span>
            <span class="mc-on">&gt; As a personal side project, I've been prototyping a video game.</span>
            <span>&gt; Source: https://x.com/trq212/status/2105333496768319969</span>
          </div>
        </div>
      </article>
      <article class="mc-row">
        <div>
          <h3>X Articles</h3>
          <p>Long-form articles convert with their full body — headings, lists, and embedded posts included.</p>
        </div>
        <div>
          <a class="mc-req" href="${EXAMPLE_PATH}?thread=off" target="_blank" rel="noreferrer">mdfromx.com${EXAMPLE_PATH}?thread=off</a>
          <div class="mc-lines">
            <span class="mc-on">## Using Claude Code: The Unreasonable Effectiveness of HTML</span>
            <span>This is now also on the Claude Blog.</span>
            <span class="mc-on"># Why HTML?</span>
            <span class="mc-on">## Information Density</span>
            <span>HTML can convey much richer information compared to markdown. …</span>
          </div>
        </div>
      </article>
      <article class="mc-row">
        <div>
          <h3>Obsidian frontmatter</h3>
          <p><code>?format=obsidian</code> adds YAML frontmatter with author, date, and source URL, ready for your vault.</p>
        </div>
        <div>
          <a class="mc-req" href="${EXAMPLE_PATH}?format=obsidian&amp;thread=off" target="_blank" rel="noreferrer">mdfromx.com${EXAMPLE_PATH}?format=obsidian&amp;thread=off</a>
          <div class="mc-lines">
            <span>---</span>
            <span class="mc-on">source: https://x.com${EXAMPLE_PATH}</span>
            <span class="mc-on">author: Thariq</span>
            <span class="mc-on">author_handle: trq212</span>
            <span class="mc-on">published: Fri May 08 17:56:30 +0000 2026</span>
            <span class="mc-on">tags: [twitter, x, trq212]</span>
            <span>---</span>
          </div>
        </div>
      </article>
    </div>
  </div>
</section>
<section class="mc mc-night">
  <i class="mc-dusk" aria-hidden="true"></i>
  <div class="mc-wrap">

    <div id="agents" class="mc-block">
      <h2 class="mc-h2">Three ways to point an agent at it.</h2>
      <div>
        <div class="mc-way">
          <h3 class="sr-only">Agent prompt</h3>
          <div class="mc-give">
            <blockquote class="mc-say">To read an X post,<br> swap x.com for <b>mdfromx.com</b>.</blockquote>
            <button type="button" class="mc-copybtn" data-copy="To read an X post, swap x.com for mdfromx.com." hidden>Copy</button>
          </div>
        </div>
        <div class="mc-way">
          <h3>Install the skill.</h3>
          <p>For Amp, Claude Code and other agents that support skills.</p>
          <div class="mc-give">
            <p class="mc-line"><i>$ </i>${SKILL_CMD}</p>
            <button type="button" class="mc-copybtn" data-skill data-copy="${SKILL_CMD}" hidden>Copy</button>
          </div>
        </div>
        <div class="mc-way">
          <h3>Call the API.</h3>
          <p>See <a href="/docs/posts">post options</a> for JSON, thread controls and metadata.</p>
          <div class="mc-give">
            <p class="mc-line"><i>$ </i>${API_CMD}</p>
            <button type="button" class="mc-copybtn" data-copy="${API_CMD}" hidden>Copy</button>
          </div>
        </div>
      </div>
    </div>

    <div id="resources" class="mc-block">
      <h2 class="mc-h2">Docs and tools.</h2>
      <div class="mc-docs">
        <a href="/docs">API documentation <span>/docs</span></a>
        <a href="/docs/posts">Posts and threads <span>/docs/posts</span></a>
        <a href="/openapi.json">OpenAPI 3.1 description <span>/openapi.json</span></a>
        <a href="/mcp">MCP server <span>/mcp</span></a>
        <a href="/llms.txt">llms.txt <span>/llms.txt</span></a>
        <a href="https://github.com/pc-style/x-md" target="_blank" rel="noreferrer">Source on GitHub <span>MIT-licensed</span></a>
      </div>
    </div>

    <div id="faq" class="mc-block">
      <h2 class="mc-h2">Common questions.</h2>
      <div class="mc-faq">
        ${FAQ_ITEMS}
      </div>
    </div>

  </div>
</section>

    <!-- action: the page closes at dawn, on the name -->
    <section class="night sky-band sky-band-closing deferred-section">
      <div class="dawn-sky" style="background: ${DAWN_FALLBACK}" aria-hidden="true"><canvas class="gradient-canvas" data-gradient="dawn"></canvas></div>
      <div class="relative mx-auto max-w-[1200px] px-6 pt-24 pb-(--band-pad) text-center sm:px-8 md:pt-32">
        <h2 class="mx-auto max-w-[18ch] text-[clamp(2.2rem,5vw,4rem)] leading-[1.05] font-black tracking-tight text-ink">
          Read a post the way your agent does.
        </h2>
        <div class="mt-10 flex flex-wrap items-center justify-center gap-3">
          <a href="#convert" class="btn-primary h-[52px] px-7 text-[15px]">Convert a post</a>
          <a href="https://github.com/pc-style/x-md" target="_blank" rel="noreferrer" class="btn-ghost h-[52px] px-7 text-[15px]">Star on GitHub</a>
        </div>
        ${hostMark}
      </div>
    </section>
  </main>

  ${footerHtml('landing')}
</div>
`
}
