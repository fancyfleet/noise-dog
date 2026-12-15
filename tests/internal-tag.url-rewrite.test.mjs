// noise.dog: the `internal=<tag>` marker survives the page's own URL rewrites.
//
// Ticket: LIF-1211 (follow-up to LIF-691 / LIF-938). Register: life-os/development/test-writing-policy.md.
//
// Background. A visit loaded with `?internal=<tag>` sends every GoatCounter hit under `internal/<tag>/`
// (tests/activation-events.test.mjs AC4). The tag is read once per page load, so the *same* page load
// stays internal. But `updatePresetUrl` calls history.replaceState with a bare `/<slug>`, which drops the
// whole query string. After a tester switches preset, the address bar no longer carries `internal=`, so a
// reload or a copied link is a PUBLIC visit and pollutes the public numerator and denominator.
//
// Every test drives the real index.html and brown-noise.html in real Chromium through the shared harness
// (tests/support/visit.mjs): real controls (mouse clicks, key presses, the volume slider), the real
// GoatCounter count.js recording what it would receive, a real reload, and a second, fresh browser context
// opened on the address-bar URL ("the copied link"). history.replaceState is wrapped by a call-through
// recorder that only records the URL argument; nothing in the page is stubbed.
//
// Invariants protected (TS-4):
//   I1  Whatever rewrites the address bar, a visit that began internal is still internal when the address
//       is reloaded or copied: the same valid tag, exactly once. (AC1)
//   I2  A visit that began public gets exactly the URLs it gets today: the page's rewrites add nothing
//       to a public URL, whatever its query looks like. (AC2)
//   I3  Rewriting never upgrades or downgrades a tag: a malformed or repeated `internal` stays malformed
//       (reload -> internal/invalid/), it is neither promoted to a valid tag nor dropped to public. (AC3)
//   I4  Remembering the tag costs the visitor nothing durable: no cookie, localStorage or sessionStorage
//       entry, and no URL parameter beyond `internal` and the existing `v`. (AC4)
//   I5  index.html and brown-noise.html rewrite identically. (AC5)
//   I6  Public pageview paths and event names do not move. (AC6)
//
// Rows that are GREEN at the base SHA are deliberate regression guards (AC2, AC4, AC6, and the volume-only
// and same-load rows of AC1/AC3). The hand-off lists which rows are red at base and what they fail on.
//
// Waits (TS-17): the only waits are the harness's own `settle()` after an input (a 150 ms drain before
// beacons are read, as in every other suite here) and `untilPageview`, which polls from Node until the
// reload's or copied link's pageview beacon is recorded (an event only the NEW document produces, so the
// previous document's hits cannot satisfy it) under a computed budget. No test asserts a real-time bound.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  launch, openVisit, budgetMs, ENGAGED_SECS, TOLERANCE_SECS, ORIGIN,
} from './support/visit.mjs';
import { BROWN_NOISE_TITLE } from './support/brown-noise-contract.mjs';

let browser;
before(async () => { browser = await launch(); });
after(async () => { if (browser) await browser.close(); });

// ─── Fixed facts of the page under test ──────────────────────────────

const PRESET_SLUGS = ['deep-focus', 'midnight-rain', 'embers', 'coastal-wind', 'drift'];
const DOCS = [
  { label: 'index.html (/)', path: '/', homepageTitle: true, pageviewPath: '' },
  { label: 'brown-noise.html (/brown-noise)', path: '/brown-noise', homepageTitle: false, pageviewPath: 'brown-noise' },
];

// The LIF-691 tag contract, restated from README / activation-events AC4: letters, digits, '.', '_', '-',
// 1..64 chars, not made only of dots; exactly one `internal` parameter. Anything else is `invalid`.
const VALID_TAG = /^[A-Za-z0-9._-]{1,64}$/;
function classifyInternal(search) {
  const vals = new URLSearchParams(search).getAll('internal');
  if (!vals.length) return { kind: 'absent' };
  const ok = vals.length === 1 && VALID_TAG.test(vals[0]) && /[^.]/.test(vals[0]);
  return ok ? { kind: 'valid', tag: vals[0] } : { kind: 'invalid' };
}

const TAG = 'LIF-1211-qa';
const norm = (p) => String(p ?? '').replace(/^\//, '');

// Budget for the whole row: harness base + a little simulated time + the polls for a reload and a copied link.
const ROW = budgetMs(30);
// Polling for a pageview beacon: 50 ms ticks, bounded by the harness's own browser-launch budget.
const POLL_MS = 50;
const POLL_BUDGET_MS = 10_000;

// ─── Harness additions ───────────────────────────────────────────────

/** Runs before any page script: a call-through recorder of the URL argument of every replaceState call. */
function recordReplaceState() {
  const proto = History.prototype;
  const real = proto.replaceState;
  window.__replaceStateCalls = [];
  proto.replaceState = function replaceState(state, title, url) {
    window.__replaceStateCalls.push(url === undefined || url === null ? null : String(url));
    return real.apply(this, arguments);
  };
}

async function openDoc(doc, query = '', opts = {}) {
  const v = await openVisit(browser, opts);
  try {
    await v.context.addInitScript(recordReplaceState);
    await v.gotoPath(`${doc.path}${query}`);
    const title = await v.page.title();
    if (doc.homepageTitle) assert.notEqual(title, BROWN_NOISE_TITLE, `${doc.path} must be the homepage document`);
    else assert.equal(title, BROWN_NOISE_TITLE, `${doc.path} must be the route's own document, not the homepage fallback`);
    return v;
  } catch (err) {
    await v.close();
    throw err;
  }
}

async function withDoc(doc, query, fn, opts) {
  const v = await openDoc(doc, query, opts);
  try {
    await fn(v);
    assert.deepEqual(v.pageErrors, [], 'the page must not throw');
  } finally {
    await v.close();
  }
}

const replaceCalls = (v) => v.page.evaluate(() => window.__replaceStateCalls);
const currentUrl = (v) => new URL(v.page.url());

/** Poll from Node until a pageview (non-event) beacon recorded after `since` exists. */
async function untilPageview(v, since) {
  for (let waited = 0; waited <= POLL_BUDGET_MS; waited += POLL_MS) {
    if (v.hits.slice(since).some((h) => !h.event)) { await v.settle(); return; }
    await sleep(POLL_MS);
  }
  throw new Error(`no pageview beacon after ${POLL_BUDGET_MS} ms (hits: ${JSON.stringify(v.hits.slice(since).map((h) => h.p))})`);
}

// ─── Actions: every control that rewrites the address bar ───────────

const click = (i) => ({
  name: `click preset ${i}`,
  async run(v, st) { await v.clickPreset(i); st.index = i; return { kind: 'preset', slug: PRESET_SLUGS[i] }; },
});
const key = (code, delta) => ({
  name: `key ${code}`,
  async run(v, st) {
    await v.pressKey(code);
    st.index = (st.index + delta + PRESET_SLUGS.length) % PRESET_SLUGS.length;
    return { kind: 'preset', slug: PRESET_SLUGS[st.index] };
  },
});
const volKey = (code) => ({
  name: `key ${code}`,
  async run(v) { await v.pressKey(code); return { kind: 'volume' }; },
});
const slider = (val) => ({
  name: `slider -> ${val}`,
  async run(v) { await v.page.locator('#volume').fill(String(val)); await v.settle(); return { kind: 'volume' }; },
});

/** Perform actions in order; after each one hand `{ action, effect, url, calls }` to `check`. */
async function perform(v, actions, check) {
  const st = { index: 0 };
  const trace = [];
  for (const action of actions) {
    const effect = await action.run(v, st);
    if (effect.kind === 'volume') effect.value = parseInt(await v.page.inputValue('#volume'), 10);
    const step = { action: action.name, effect, url: currentUrl(v), calls: await replaceCalls(v) };
    trace.push(step);
    if (check) check(step);
  }
  return trace;
}

// ─── Assertions shared by the internal rows ─────────────────────────

function assertTagKept(step, tag) {
  const got = step.url.searchParams.getAll('internal');
  assert.deepEqual(got, [tag], `after "${step.action}" the address bar must still carry internal=${tag} exactly once (got ${step.url.href})`);
  if (step.effect.kind === 'preset') {
    assert.equal(step.url.pathname, `/${step.effect.slug}`, `after "${step.action}" the path is the preset's own path, as today (got ${step.url.href})`);
  } else {
    const expected = step.effect.value === 50 ? [] : [String(step.effect.value)];
    assert.deepEqual(step.url.searchParams.getAll('v'), expected, `after "${step.action}" the volume parameter is written as today (got ${step.url.href})`);
  }
}

/** Reload the page and play a moment; return the hits that reload produced. */
async function reloadAndPlay(v) {
  const since = v.hits.length;
  await v.reload();
  await untilPageview(v, since);
  await v.clickPlay();
  await v.advance(5);
  return v.beacons.slice(since);
}

/** Open the address-bar URL in a brand-new browser context (a copied/pasted link) and return its hits. */
async function openCopiedLink(url) {
  const fresh = await openVisit(browser);
  try {
    await fresh.gotoPath(`${url.pathname}${url.search}`);
    await untilPageview(fresh, 0);
    await fresh.clickPlay();
    await fresh.advance(5);
    assert.deepEqual(fresh.pageErrors, [], 'the page must not throw');
    return fresh.beacons;
  } finally {
    await fresh.close();
  }
}

function assertAllUnder(hits, prefix, why) {
  const paths = hits.map((h) => norm(h.p));
  assert.ok(hits.some((h) => !h.event), `${why}: a pageview was sent (hits: ${JSON.stringify(paths)})`);
  assert.deepEqual(paths.filter((p) => !p.startsWith(prefix)), [], `${why}: every hit must be under ${prefix}, none on a public path (hits: ${JSON.stringify(paths)})`);
  assert.ok(paths.includes(`${prefix}audio_start`), `${why}: audio_start is counted under ${prefix} (hits: ${JSON.stringify(paths)})`);
  assert.ok(paths.some((p) => p === prefix), `${why}: the pageview is counted under ${prefix} (hits: ${JSON.stringify(paths)})`);
}

// ═══ AC1: a valid tag survives preset and volume rewrites ════════════

describe('AC1: a valid internal tag stays in the URL the page writes (I1)', () => {
  const SCENARIOS = [
    { name: 'preset switch', actions: [click(1)] },
    { name: 'volume change by key', actions: [volKey('ArrowUp')] },
    { name: 'volume change by slider', actions: [slider(70)] },
    { name: 'preset then volume', actions: [click(2), volKey('ArrowUp')] },
    { name: 'volume then preset', actions: [volKey('ArrowUp'), click(3)] },
    { name: 'keyboard preset switches (right, right, left)', actions: [key('ArrowRight', 1), key('ArrowRight', 1), key('ArrowLeft', -1)] },
    { name: 're-selecting the current preset', actions: [click(0)] },
    { name: 'several presets then slider then preset', actions: [click(1), click(4), slider(20), click(2)] },
  ];

  for (const doc of DOCS) {
    for (const scenario of SCENARIOS) {
      it(`${doc.label}: ${scenario.name} - the rewritten URL, a reload and a copied link all stay internal`, { timeout: ROW }, async () => {
        await withDoc(doc, `?internal=${TAG}`, async (v) => {
          await perform(v, scenario.actions, (step) => assertTagKept(step, TAG));
          const finalUrl = currentUrl(v);
          assertAllUnder(await reloadAndPlay(v), `internal/${TAG}/`, 'after a reload');
          assertAllUnder(await openCopiedLink(finalUrl), `internal/${TAG}/`, `after opening the copied link ${finalUrl.href}`);
        });
      });
    }
  }

  // Input class: what a valid tag can look like (length boundary, dots, case, separators). The tag in the
  // rewritten URL is the SAME tag, byte for byte, not a normalised one.
  const TAG_CLASSES = {
    'mixed case, digits and every allowed separator': 'a.b_c-D9',
    'exactly 64 characters (the boundary)': 'x'.repeat(64),
    'leading dot': '.hidden',
    'embedded double dot': 'a..b',
    'single character': 'q',
  };
  for (const doc of DOCS) {
    for (const [label, tag] of Object.entries(TAG_CLASSES)) {
      it(`${doc.label}: tag class "${label}" survives preset then volume, and the reload is internal`, { timeout: ROW }, async () => {
        await withDoc(doc, `?internal=${tag}`, async (v) => {
          await perform(v, [click(1), volKey('ArrowUp')], (step) => assertTagKept(step, tag));
          assertAllUnder(await reloadAndPlay(v), `internal/${tag}/`, 'after a reload');
        });
      });
    }
  }

  // Input class: where `internal` sits among other query parameters the page understands.
  const COMPANIONS = {
    'first, then volume and legacy preset': `?internal=${TAG}&v=30&p=em`,
    'between other parameters': `?p=em&internal=${TAG}&v=30`,
    'last': `?v=30&internal=${TAG}`,
  };
  for (const doc of DOCS) {
    for (const [label, query] of Object.entries(COMPANIONS)) {
      it(`${doc.label}: internal=<tag> ${label} survives a preset switch and a volume change`, { timeout: ROW }, async () => {
        await withDoc(doc, query, async (v) => {
          await perform(v, [click(2), volKey('ArrowUp')], (step) => assertTagKept(step, TAG));
          assertAllUnder(await reloadAndPlay(v), `internal/${TAG}/`, 'after a reload');
        });
      });
    }
  }
});

// ═══ AC2: public behaviour byte-identical to today ═══════════════════

describe('AC2: a visit without a valid internal parameter gets exactly today\'s URLs (I2)', () => {
  // The oracle is the base implementation's behaviour, stated here (not read from the page):
  //   preset -> history.replaceState(null, '', '/<slug>')                (query and fragment dropped)
  //   volume -> history.replaceState(null, '', <current href with v set to the value, or removed at 50>)
  const presetArg = (slug) => `/${slug}`;
  function volumeArg(href, val) {
    const u = new URL(href);
    if (val === 50) u.searchParams.delete('v'); else u.searchParams.set('v', val);
    return u.toString();
  }

  // Public query forms: nothing, ordinary shared-link parameters, and look-alikes that are NOT `internal`
  // (case, prefix, suffix, a different key, the fragment). None of them may be treated as the marker.
  const PUBLIC_QUERIES = {
    'no query': '',
    'volume only': '?v=30',
    'legacy preset and volume': '?p=em&v=30',
    'tracking parameter': '?utm_source=newsletter&utm_medium=email',
    'capitalised key (Internal)': '?Internal=LIF-1211-qa',
    'upper-case key (INTERNAL)': '?INTERNAL=x',
    'longer key (internal_tag)': '?internal_tag=x',
    'prefixed key (xinternal)': '?xinternal=x',
    'hyphenated key (internal-x)': '?internal-x=1',
    'internal in the fragment, not the query': '#internal=LIF-1211-qa',
  };
  const ACTIONS = [volKey('ArrowUp'), click(2), volKey('ArrowDown'), volKey('ArrowDown'), click(4), slider(50), click(0), slider(85)];

  for (const doc of DOCS) {
    for (const [label, query] of Object.entries(PUBLIC_QUERIES)) {
      it(`${doc.label}: ${label} - every replaceState URL is byte-identical to today's, and the visit stays public`, { timeout: ROW }, async () => {
        await withDoc(doc, query, async (v) => {
          let href = `${ORIGIN}${doc.path}${query}`;
          const expected = [];
          await perform(v, ACTIONS, (step) => {
            if (step.effect.kind === 'preset') {
              expected.push(presetArg(step.effect.slug));
              href = new URL(presetArg(step.effect.slug), href).href;
            } else {
              const arg = volumeArg(href, step.effect.value);
              expected.push(arg);
              href = arg;
            }
            assert.deepEqual(step.calls, expected, `after "${step.action}" the URLs passed to history.replaceState so far`);
            assert.equal(step.url.href, new URL(expected[expected.length - 1], ORIGIN).href, `after "${step.action}" the address bar`);
          });
          const since = v.hits.length;
          await v.reload();
          await untilPageview(v, since);
          assert.deepEqual(v.beacons.slice(since).filter((h) => /internal/i.test(String(h.p))), [], 'a public reload sends nothing under internal/');
        });
      });
    }
  }

  it('pinned literals (oracle self-check): a public preset click writes "/midnight-rain", a volume change writes the absolute URL with v', { timeout: ROW }, async () => {
    await withDoc(DOCS[0], '?p=em&v=30', async (v) => {
      await perform(v, [click(1), volKey('ArrowUp')]);
      assert.deepEqual(await replaceCalls(v), ['/midnight-rain', 'https://noise.dog/midnight-rain?v=35']);
    });
  });
});

// ═══ AC3: malformed or repeated tags are neither promoted nor dropped ═

describe('AC3: URL rewriting never repairs or removes a malformed internal tag (I3)', () => {
  // Input class: every way the LIF-691 contract calls a tag malformed. The reload must still be
  // `internal/invalid/`: promoted to a valid tag (internal/a/) is wrong, and dropped to public is wrong.
  const MALFORMED = {
    'empty value': 'internal=',
    'bare key, no value': 'internal',
    'dots only': 'internal=.',
    'dot-dot': 'internal=..',
    'whitespace': 'internal=a%20b',
    'encoded slash': 'internal=a%2Fb',
    'markup': 'internal=%3Cscript%3E',
    '65 characters (one past the boundary)': `internal=${'x'.repeat(65)}`,
    'repeated, different values': 'internal=a&internal=b',
    'repeated, identical values': 'internal=a&internal=a',
    'repeated, valid then empty': 'internal=a&internal=',
    'repeated, empty then valid': 'internal=&internal=a',
    'repeated around another parameter': 'internal=a&v=30&internal=b',
  };

  async function runMalformed(doc, raw, actions) {
    await withDoc(doc, `?${raw}`, async (v) => {
      assert.deepEqual(classifyInternal(`?${raw}`), { kind: 'invalid' }, 'precondition: the starting query is malformed by the LIF-691 contract');
      await perform(v, actions, (step) => {
        const c = classifyInternal(step.url.search);
        assert.notEqual(c.kind, 'valid', `after "${step.action}" the address bar must not carry a valid tag promoted from a malformed one (${step.url.href})`);
      });
      const finalUrl = currentUrl(v);
      assertNoPublicLeak(await reloadAndPlay(v), 'after a reload');
      assertNoPublicLeak(await openCopiedLink(finalUrl), `after opening the copied link ${finalUrl.href}`);
    });
  }
  function assertNoPublicLeak(hits, why) {
    const paths = hits.map((h) => norm(h.p));
    assert.ok(hits.some((h) => !h.event), `${why}: a pageview was sent`);
    assert.deepEqual(paths.filter((p) => !p.startsWith('internal/invalid/')), [], `${why}: every hit stays under internal/invalid/ (hits: ${JSON.stringify(paths)})`);
    assert.ok(paths.includes('internal/invalid/'), `${why}: the pageview is counted under internal/invalid/ (hits: ${JSON.stringify(paths)})`);
    assert.ok(paths.includes('internal/invalid/audio_start'), `${why}: audio_start is counted under internal/invalid/ (hits: ${JSON.stringify(paths)})`);
  }

  for (const doc of DOCS) {
    for (const [label, raw] of Object.entries(MALFORMED)) {
      it(`${doc.label}: ${label} - preset switch then volume change, reload and copied link all stay internal/invalid/`, { timeout: ROW }, async () => {
        await runMalformed(doc, raw, [click(1), volKey('ArrowUp')]);
      });
    }
    for (const label of ['repeated, different values', 'repeated, identical values', 'empty value', 'whitespace']) {
      it(`${doc.label}: ${label} - volume changes alone (key, then slider) leave it internal/invalid/`, { timeout: ROW }, async () => {
        await runMalformed(doc, MALFORMED[label], [volKey('ArrowUp'), slider(70)]);
      });
    }
    for (const label of ['repeated, different values', 'empty value', '65 characters (one past the boundary)']) {
      it(`${doc.label}: ${label} - volume change then preset switch (the other order) stays internal/invalid/`, { timeout: ROW }, async () => {
        await runMalformed(doc, MALFORMED[label], [volKey('ArrowUp'), click(3)]);
      });
    }
  }
});

// ═══ AC4: no new persistent identifier ═══════════════════════════════

describe('AC4: no cookie, storage entry, fingerprint or extra URL parameter is added (I4)', () => {
  const FLOW = [click(1), volKey('ArrowUp'), slider(65), click(3)];

  async function storageAfterFlow(doc, query) {
    let snapshot;
    await withDoc(doc, query, async (v) => {
      await perform(v, FLOW);
      await v.clickPlay();
      await v.advance(5);
      await reloadAndPlay(v);
      snapshot = {
        cookies: (await v.context.cookies()).map((c) => `${c.name}=${c.value}`),
        page: await v.page.evaluate(() => ({
          documentCookie: document.cookie,
          local: Object.entries(localStorage),
          session: Object.entries(sessionStorage),
        })),
        urlParams: [...currentUrl(v).searchParams.keys()].sort(),
      };
    });
    return snapshot;
  }

  for (const doc of DOCS) {
    it(`${doc.label}: an internal visit leaves exactly the storage a public visit leaves, and never the tag`, { timeout: ROW }, async () => {
      const publicRun = await storageAfterFlow(doc, '');
      const internalRun = await storageAfterFlow(doc, `?internal=${TAG}`);
      assert.deepEqual(internalRun.cookies, publicRun.cookies, 'cookies: nothing beyond what a public visit has');
      assert.deepEqual(internalRun.page.documentCookie, publicRun.page.documentCookie, 'document.cookie: nothing beyond what a public visit has');
      assert.deepEqual(internalRun.page.local, publicRun.page.local, 'localStorage: nothing beyond what a public visit has');
      assert.deepEqual(internalRun.page.session, publicRun.page.session, 'sessionStorage: nothing beyond what a public visit has');
      assert.equal(JSON.stringify(internalRun).toLowerCase().includes(TAG.toLowerCase()), false, `the tag is not stored anywhere but the address bar (${JSON.stringify(internalRun)})`);
    });

    it(`${doc.label}: the rewritten URL carries only internal and v, with nothing generated`, { timeout: ROW }, async () => {
      await withDoc(doc, `?internal=${TAG}`, async (v) => {
        await perform(v, FLOW, (step) => {
          const names = [...new Set(step.url.searchParams.keys())].sort();
          assert.deepEqual(names.filter((n) => !['internal', 'v'].includes(n)), [], `after "${step.action}" no parameter other than internal and v (got ${step.url.href})`);
          const tags = step.url.searchParams.getAll('internal');
          assert.ok(tags.length === 0 || (tags.length === 1 && tags[0] === TAG), `after "${step.action}" the tag, where present, is the visitor's own and unchanged (got ${step.url.href})`);
        });
      });
    });
  }
});

// ═══ AC5: identical in both documents ════════════════════════════════

describe('AC5: index.html and brown-noise.html rewrite identically (I5)', () => {
  const ACTIONS = [click(1), volKey('ArrowUp'), click(4), slider(50), click(0), slider(15)];

  async function urlsFor(doc, query) {
    const urls = [];
    await withDoc(doc, query, async (v) => {
      await perform(v, ACTIONS, (step) => urls.push(step.url.pathname + step.url.search));
    });
    return urls;
  }

  for (const [label, query] of [['an internal visit', `?internal=${TAG}`], ['a malformed-tag visit', '?internal=a&internal=b'], ['a public visit', '?v=30']]) {
    it(`${label}: the same action sequence yields the same address-bar URLs in both documents`, { timeout: ROW }, async () => {
      const [home, brown] = [await urlsFor(DOCS[0], query), await urlsFor(DOCS[1], query)];
      assert.deepEqual(brown, home, 'brown-noise.html must rewrite exactly as index.html does');
    });
  }
});

// ═══ AC6: public pageview paths and event names are unchanged ════════

describe('AC6: public pageview paths and event names do not change (I6)', () => {
  for (const doc of DOCS) {
    it(`${doc.label}: a public visit that switches preset, changes volume and plays sends the same public pageview and exactly the two public events`, { timeout: budgetMs(ENGAGED_SECS + 40) }, async () => {
      await withDoc(doc, '', async (v) => {
        const firstPageview = v.hits.filter((h) => !h.event).map((h) => norm(h.p));
        assert.deepEqual(firstPageview, [doc.pageviewPath], 'the load pageview keeps its public path');
        await perform(v, [click(2), volKey('ArrowUp')]);
        await v.clickPlay();
        await v.advance(ENGAGED_SECS + TOLERANCE_SECS);
        assert.deepEqual(v.events(), ['audio_start', 'engaged_10min'], 'the events keep their public names, once each, in order');
        assert.deepEqual(v.beacons.filter((h) => /internal/i.test(String(h.p))), [], 'a public visit never sends an internal/ path');
        const since = v.hits.length;
        await v.reload();
        await untilPageview(v, since);
        // The reloaded address is /embers, which the origin answers with index.html for BOTH starting documents,
        // so its pageview is the homepage's (canonical) path today.
        assert.deepEqual(v.beacons.slice(since).filter((h) => !h.event).map((h) => norm(h.p)), [''], 'a public reload after a preset switch keeps today\'s public pageview path');
      });
    });
  }

  it('an internal visit still prefixes pageview and both events, once each, after URL rewrites (the names behind the prefix are unchanged)', { timeout: budgetMs(ENGAGED_SECS + 40) }, async () => {
    await withDoc(DOCS[0], `?internal=${TAG}`, async (v) => {
      await perform(v, [click(2), volKey('ArrowUp')]);
      await v.clickPlay();
      await v.advance(ENGAGED_SECS + TOLERANCE_SECS);
      assert.deepEqual(v.events().sort(), [`internal/${TAG}/audio_start`, `internal/${TAG}/engaged_10min`].sort());
      assert.deepEqual(v.beacons.filter((h) => !norm(h.p).startsWith(`internal/${TAG}/`)), [], 'no hit outside the internal namespace');
    });
  });
});
