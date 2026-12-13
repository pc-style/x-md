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

const SKILL_CMD = 'bunx skills add pc-style/x-md -g -y'

/**
 * The bird's flight: the points of one cubic Bézier path that ends at the tip
 * of its tail. The dotted trail is this path, and with motion the bird glides
 * in along it, turning with it, while a mask uncovers the trail behind it
 * (`flight.css`). A phone gets the same route squeezed toward the tail, so the
 * loop fits beside the bird.
 */
const ROUTE = [[-820, 90], [-490, -38], [-415, 202], [-245, 119], [-192, 12], [-197, 73], [-102, 159], [15, 115]]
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
 * The bird at the end of the page, come down over the name on the short
 * route. With motion it flies in as the name is typed. It sits inside the
 * name's own box, so it carries no whitespace: the name's text stays the name.
 */
const LANDED_BIRD = `<svg aria-hidden="true" class="bird landing" viewBox="0 0 180 140" style="${routeVars(ROUTE_NARROW, ROUTE_NARROW)}">${trail('trail-landing', ROUTE_NARROW, 'trail-landing')}<g class="glider">${ORIGAMI}</g></svg>`.replace(/>\s+</g, '><')

/**
 * The closing band ends on the product's name at full size, at dawn.
 * One box per letter of "mdfrom", so `motion.ts` can type them in front of the
 * host, the way the product is used. The markup is the finished name; the
 * canvas fills the letters with live chrome where the browser can mask to text.
 */
const hostMark = `<p class="host-mark" aria-hidden="true"><span class="host-mark-prefix"><canvas class="gradient-canvas host-mark-fill" data-gradient="name"></canvas>${[...'mdfrom']
  .map((letter, i) => `<span style="--i:${i}">${letter}</span>`)
  .join('')}</span><span class="host-mark-caret"></span><span class="host-mark-host">x.com</span>${LANDED_BIRD}</p>`

/**
 * Shared with the FAQPage JSON-LD in `index.html`, which must repeat these
 * strings verbatim: structured data may only describe content the page shows.
 */
export const FAQ: { question: string; answer: string }[] = [
  {
    question: 'Do I need an X or Twitter API key to use x.md?',
    answer:
      'No. The hosted service reads public X content through public upstream providers, so there is no X API key, no developer account, and no sign-in of any kind. Rate limits take the place of authentication.',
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
      'Yes. Live search is the scarce path: public callers get 5 uncached searches per minute per IP address, plus a further per-IP budget over a fifteen-minute window. Post and profile reads are cached for an hour by default, so repeat reads of the same URL usually never reach upstream.',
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
  {
    question: 'How do I point an agent at it?',
    answer:
      'Three ways: tell the agent in its prompt to swap x.com for mdfromx.com, install the browse-x skill, or call the documented HTTP API described at /docs, /openapi.json, and /mcp.',
  },
]

/**
 * Query parameters, the Accept header and site paths render as code chips. The
 * visible text stays identical to `FAQ`, so the JSON-LD copy still matches it.
 */
function faqAnswerHtml(answer: string): string {
  return answer.replace(
    /\?[a-z]+=[a-z]+|Accept: application\/json|(?<=\s)\/(?:docs|openapi\.json|mcp)\b/g,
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
const DESCENT = "M-20 -440C-60 -330 -215 -280 -215 -90C-215 60 -225 185 -154 119S-120 12 -123 73S-61 159 15 115"
export function landingHtml(chrome: ChromeData = {}): string {
  return `
<div class="x-root flight w-full max-w-full overflow-x-clip">
  <a href="#convert" class="skip-link">Skip to converter</a>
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
      <p class="flight-intro">Swap <strong>x.com</strong> for <strong><span>mdfrom</span>x.com</strong> to turn any public post,<br> thread or article into Markdown your agent can read.</p>
      <form data-convert-form id="convert" class="convert-shell" action="/api/v1/posts" method="get" target="_blank" rel="noopener noreferrer">
        <input type="hidden" name="thread" value="full" />
        <label for="x-url" class="sr-only">X status URL</label>
        <svg aria-hidden="true" width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
          <path d="M10 7 13 4a5 5 0 0 1 7 7l-3 3M14 17l-3 3a5 5 0 0 1-7-7l3-3M8 16l8-8"/>
        </svg>
        <input id="x-url" data-convert-input type="url" name="url" required inputmode="url" autocomplete="off" spellcheck="false" placeholder="Paste an X link" aria-describedby="convert-note" />
        <button type="submit">Get Markdown
          <svg aria-hidden="true" width="19" height="19" viewBox="0 0 20 20"><path d="M2 10h16m-7-7 7 7-7 7" stroke="currentColor" stroke-width="2" fill="none"/></svg>
        </button>
      </form>
      <p id="convert-note" class="sr-only">Opens the converted post in a new tab.</p>
      <a class="flight-example" href="#how"><span>See an example</span> <span aria-hidden="true">↓</span></a>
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
    <svg class="mc-bird" style="--route: path('${DESCENT}'); --tail: ${TAIL_X}px ${TAIL_Y}px" aria-hidden="true" viewBox="0 0 180 140">
      <mask id="mc-trail" maskUnits="userSpaceOnUse" x="-500" y="-700" width="900" height="1000"><path d="${DESCENT}" pathLength="1" stroke="white" stroke-width="6" fill="none"/></mask>
      <path class="mc-trail" d="${DESCENT}" mask="url(#mc-trail)"/>
      <g class="mc-glider">${ORIGAMI}</g>
    </svg>
    <p class="mc-cmd"><span>$ curl <b><i>mdfrom</i>x.com</b>/${EXAMPLE_HANDLE}/status/</span><wbr>${EXAMPLE_ID}</p>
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
    <h2 class="mc-h">Nothing important gets dropped.</h2>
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
          <h3>Say it in the prompt.</h3>
          <p>One line is enough. Every agent that can fetch a URL now reads tweets.</p>
          <div class="mc-give">
            <blockquote class="mc-say">To read an X post,<br> swap x.com for <b>mdfrom</b>x.com.</blockquote>
            <button type="button" class="mc-copybtn" data-copy="To read an X post, swap x.com for mdfromx.com." hidden>Copy</button>
          </div>
        </div>
        <div class="mc-way">
          <h3>Install the skill.</h3>
          <p>One command teaches Amp, Claude Code, and friends the host swap permanently.</p>
          <div class="mc-give">
            <p class="mc-line"><i>$ </i>${SKILL_CMD}</p>
            <button type="button" class="mc-copybtn" data-skill data-copy="${SKILL_CMD}" hidden>Copy</button>
          </div>
        </div>
        <div class="mc-way">
          <h3>Call the API.</h3>
          <p>The same Markdown, with JSON and raw variants. Every route, parameter, and limit is written down in the <a href="/docs">API documentation</a> and described again in <a href="/openapi.json">OpenAPI</a>.</p>
          <div class="mc-give">
            <p class="mc-line">GET /api/v1/posts?url=…</p>
          </div>
        </div>
      </div>
    </div>

    <div id="resources" class="mc-block">
      <h2 class="mc-h2">The documentation, and a machine-readable copy of it.</h2>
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
        <p class="mt-8 text-[14px] text-ink-3">
          MIT-licensed. Fork it, deploy to Vercel, and the same swap works on
          <a href="/docs/self-hosting" class="font-medium text-accent hover:text-accent-deep">your own domain</a>.
        </p>
        ${hostMark}
      </div>
    </section>
  </main>

  ${footerHtml('landing')}
</div>
`
}
