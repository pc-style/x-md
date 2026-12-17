import { expect, test } from 'vitest'
import { GRADIENTS } from './gradients'
import { landingHtml } from './landing'

const html = landingHtml()
/** The visible text of trusted, prerendered markup: the segments between tags, entities decoded. */
const text = (markup: string) =>
  markup
    .split(/<[^>]+>/)
    .join('')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')

test('the closing name ships whole, one box per typed letter', () => {
  const mark = html.match(/<p class="host-mark" aria-hidden="true">[\s\S]*?<\/p>/)![0]
  expect(text(mark)).toBe('mdfromx.com')
  expect([...mark.matchAll(/<span style="--i:(\d)">/g)].map(match => Number(match[1]))).toEqual([0, 1, 2, 3, 4, 5])
})

test('every live gradient names a preset, and every sky paints its stand-in without JavaScript', () => {
  const names = [...html.matchAll(/<canvas class="gradient-canvas[^"]*" data-gradient="([a-z]+)"/g)].map(match => match[1])
  expect(names).toEqual(['dawn', 'name'])
  for (const name of names) expect(GRADIENTS).toHaveProperty(name)
  const skies = [...html.matchAll(/<div class="([a-z]+)-sky" style="background: [^"]+" aria-hidden="true">\s*<canvas class="gradient-canvas" data-gradient="([a-z]+)">/g)]
  expect(skies.map(match => match[2])).toEqual(['dawn'])
})

test('the headline and example link work without JavaScript', () => {
  const headline = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/)![1]
  expect(text(headline).replace(/\s+/g, ' ').trim()).toBe('Tweets are just markdown now.')
  expect(html).toContain('href="#how"')
  expect(html).toContain('<section id="how" ')
})

test('the comparison fetches the same post and each example links to its displayed request', () => {
  const commands = [...html.matchAll(/<p class="mc-cmd">(.*?)<\/p>/g)].map(match => text(match[1]))
  expect(commands).toEqual(['$ curl x.com/trq212/status/2052809885763747935', '$ curl mdfromx.com/trq212/status/2052809885763747935'])
  expect(text(html)).toContain('JavaScript is not available.')
  expect(text(html)).toContain('## Post · 1/11 — Thariq (@trq212)')
  const examples = [...html.matchAll(/<a class="mc-req" href="([^"]+)"[^>]*>(.*?)<\/a>/g)]
  expect(examples).toHaveLength(5)
  for (const [, path, label] of examples) expect(label).toBe(`mdfromx.com${path}`)
})

test('the converter and the install command work without JavaScript or a mouse', () => {
  // With JavaScript off the form submits natively; it must land on Markdown, not the landing page again.
  const form = html.match(/<form data-convert-form[^>]*>[\s\S]*?<\/form>/)![0]
  expect(form).toMatch(/action="\/api\/v1\/posts" method="get"/)
  expect(form).toContain('<input type="hidden" name="thread" value="full" />')
  expect(form).toMatch(/<input\s+id="x-url"[\s\S]*?name="url"/)
  const copies = [...html.matchAll(/data-copy="([^"]+)" hidden/g)].map(match => match[1])
  expect(copies).toEqual([
    'To read an X post, swap x.com for mdfromx.com.',
    'bunx skills add pc-style/x-md -g -y',
    "curl 'https://mdfromx.com/api/v1/posts?url=https://x.com/trq212/status/2052809885763747935'",
  ])
  for (const copy of copies) expect(text(html)).toContain(copy)
  expect(html).toContain('id="agents"')
  expect(html).toMatch(/<details>\s*<summary>/)
})
