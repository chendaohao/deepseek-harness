/** Real-browser evidence for Crew header route reads, replacement, and same-route recovery. */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Locator, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AgentHandle } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import { recordCrewRoutes } from '../../../packages/bundle/crew/src/routes.ts'
import type {} from '../../../packages/bundle/crew/src/recovery.ts'
import type {} from '../../../packages/subagent/tool-subagent/src/route-settings-registry.ts'
import { launchWebScaffold, watchConsole, type WebScaffold } from './scaffold.ts'

const CREW_BUNDLE_DIR = fileURLToPath(new URL('../../../packages/bundle/crew', import.meta.url))
const ORIGINAL_ROUTE = {
  provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: ReasoningEffortId('high'),
} as const
const REPLACEMENT_ROUTE = {
  provider: 'deepseek-official', model: 'deepseek-v4-flash-vision-exp', reasoningEffort: 'max',
} as const
const APPLIED_LABEL = 'Crew · Snapshot routes'
const DEFAULTS_LABEL = 'No combination applied · roles use their defaults'

describe('web e2e: Crew session header route recovery', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let replayDir: string

  beforeAll(async () => {
    // The header scenarios issue no model calls. A header-only fixture mounts
    // the keyless catalog, including the shipped Crew worker default that the
    // same-route confirmation preflights.
    replayDir = await mkdtemp(join(tmpdir(), 'dsh-crew-route-header-'))
    const replayFixture = join(replayDir, 'session.v4.jsonl')
    await writeFile(replayFixture, `${JSON.stringify({
      type: 'session', version: 4, id: 'crew-route-header-replay-catalog', createdAt: 0,
      cwd: '/', isSeeded: false, delegationDepth: 0,
    })}\n`)
    scaffold = await launchWebScaffold({
      replayFixture,
      replayProvidersOnly: true,
      replayProviders: [
        {
          id: 'deepseek-official',
          name: 'DeepSeek',
          models: [
            {
              id: ORIGINAL_ROUTE.model, name: 'DeepSeek-V4-Flash', contextWindow: 128_000,
              reasoningEfforts: ['high', 'max'], defaultReasoningEffort: 'high',
            },
            {
              id: REPLACEMENT_ROUTE.model, name: 'DeepSeek-V4-Flash-Vision-Exp', contextWindow: 1_000_000,
              reasoningEfforts: ['high', 'max'], defaultReasoningEffort: 'max',
            },
          ],
        },
        {
          id: 'workbuddy',
          name: 'Workbuddy',
          models: [{
            id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', contextWindow: 128_000,
            reasoningEfforts: ['high', 'max'], defaultReasoningEffort: 'max',
          }],
        },
      ],
      extraOverlayPath: join(CREW_BUNDLE_DIR, 'cordis.patch.yml'),
      extraInstallAnchors: [join(CREW_BUNDLE_DIR, 'package.json')],
    })
    browser = await chromium.launch()
  }, 180_000)

  afterAll(async () => {
    const failures: unknown[] = []
    await browser?.close().catch((error: unknown) => failures.push(error))
    await scaffold?.close().catch((error: unknown) => failures.push(error))
    if (replayDir !== undefined) {
      await rm(replayDir, { recursive: true, force: true }).catch((error: unknown) => failures.push(error))
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, 'Crew route header teardown failed')
  }, 180_000)

  /** Create and attach a live Crew session through the real Workspace and Host composition. */
  async function createCrew(id: string): Promise<AgentHandle> {
    const path = join(scaffold.workspaceCwd, id)
    await mkdir(path)
    const workspace = await scaffold.ctx.workspaceRegistry.create(path)
    const sessionId = SessionId(id)
    const handle = await scaffold.ctx.agents.create({
      sessionId,
      meta: { cwd: path, agentPreset: 'crew' },
      agentOptions: ORIGINAL_ROUTE,
      setup: agentCtx => scaffold.ctx.agentPresets.mount(agentCtx, 'crew').then(() => undefined),
    })
    try {
      await workspace.attachSession(sessionId)
      await scaffold.ctx.sessionPersistence.flush()
      return handle
    } catch (error) {
      await handle.dispose()
      throw error
    }
  }

  /** Open one Host-created session directly, preserving Client-startup diagnostics when its row never appears. */
  async function openSession(page: Page, id: SessionId): Promise<void> {
    const consoleErrors: string[] = []
    const pageErrors: string[] = []
    const onConsole = (message: { type(): string; text(): string }): void => {
      if (message.type() === 'error') consoleErrors.push(message.text())
    }
    const onPageError = (error: Error): void => { pageErrors.push(String(error)) }
    page.on('console', onConsole)
    page.on('pageerror', onPageError)
    try {
      await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
      const row = page.locator(`[data-row-key="session:${id}"]`)
      await row.waitFor()
      await row.click()
    } catch (error) {
      const body = await page.locator('body').innerText()
        .catch((readError: unknown) => `body innerText failed: ${String(readError)}`)
      const diagnostic = `Crew session row ${id} did not open\nbody: ${body}\nconsole errors: ${JSON.stringify(consoleErrors)}\npage errors: ${JSON.stringify(pageErrors)}`
      console.error(diagnostic)
      throw new Error(diagnostic, { cause: error })
    } finally {
      page.off('console', onConsole)
      page.off('pageerror', onPageError)
    }
  }

  /** Fail a chip wait with the rendered page and Client errors rather than another timeout extension. */
  async function waitForChip(
    page: Page,
    chip: Locator,
    tripwire: ReturnType<typeof watchConsole>,
  ): Promise<void> {
    try {
      await chip.waitFor()
    } catch (error) {
      const body = await page.locator('body').innerText()
        .catch((readError: unknown) => `body innerText failed: ${String(readError)}`)
      const diagnostic = `Crew chip ${String(chip)} did not appear\nbody: ${body}\nconsole warnings: ${JSON.stringify(tripwire.warnings)}\npage errors: ${JSON.stringify(tripwire.pageErrors)}`
      console.error(diagnostic)
      throw new Error(diagnostic, { cause: error })
    }
  }

  /** Read one session's durable Crew events after the persistence flush. */
  async function persistedCrewEvents(id: SessionId): Promise<SessionEvent[]> {
    await scaffold.ctx.sessionPersistence.flush()
    const reader = await scaffold.ctx.sessionPersistence.open(id, 'read')
    try {
      const { events } = await reader.read()
      return events.filter(event => event.type.startsWith('crew/'))
    } finally {
      await reader.close()
    }
  }

  it('retries a failed read and changes one role route with disabled controls and contained focus', async () => {
    const handle = await createCrew('crew-header-change-route')
    const id = handle.agent.session.id
    recordCrewRoutes(handle.agent.session, {
      presetId: 'snapshot-routes',
      presetName: 'Snapshot routes',
      routes: { worker: ORIGINAL_ROUTE, planner: ORIGINAL_ROUTE, reviewer: ORIGINAL_ROUTE },
    })
    let page: Page | undefined
    const replacementRequested = Promise.withResolvers<undefined>()
    const releaseReplacement = Promise.withResolvers<undefined>()
    try {
      page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'en-US' })
      const tripwire = watchConsole(page)
      await page.route('**/api/crewFormation/view', route => route.abort('failed'), { times: 1 })
      await openSession(page, id)

      const failedRead = page.getByRole('button', { name: 'Could not read the Crew combination', exact: true })
      await waitForChip(page, failedRead, tripwire)
      await failedRead.click()
      await page.getByRole('menuitem', { name: 'Retry', exact: true }).click()
      const chip = page.getByRole('button', { name: APPLIED_LABEL, exact: true })
      await waitForChip(page, chip, tripwire)

      await chip.click()
      await page.getByRole('menuitem', { name: 'Change route', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: 'Change a Crew role route', exact: true })
      const model = dialog.getByLabel('Model', { exact: true })
      await model.waitFor()
      const save = dialog.getByRole('button', { name: 'Change route', exact: true })
      // The unchanged route cannot submit, and the modal owns initial focus.
      expect(await save.isDisabled()).toBe(true)
      expect(await dialog.evaluate(element => element.contains(document.activeElement))).toBe(true)

      await model.selectOption(REPLACEMENT_ROUTE.model)
      await dialog.getByLabel('Reasoning effort', { exact: true }).selectOption(REPLACEMENT_ROUTE.reasoningEffort)
      expect(await save.isEnabled()).toBe(true)
      await page.route('**/api/crewFormation/replaceRole', async (route) => {
        replacementRequested.resolve(undefined)
        await releaseReplacement.promise
        await route.continue()
      }, { times: 1 })
      await save.focus()
      await save.click()
      await replacementRequested.promise

      expect(await save.isDisabled()).toBe(true)
      expect(await dialog.getByRole('button', { name: 'Cancel', exact: true }).last().isDisabled()).toBe(true)
      for (const label of ['Role to change', 'Provider', 'Model', 'Reasoning effort'] as const) {
        expect(await dialog.getByLabel(label, { exact: true }).isDisabled()).toBe(true)
      }
      expect(await dialog.evaluate(element => element.contains(document.activeElement))).toBe(true)
      releaseReplacement.resolve(undefined)
      await dialog.waitFor({ state: 'detached' })

      await chip.click()
      await page.getByText(
        'Worker · deepseek-official · deepseek-v4-flash-vision-exp · max',
        { exact: true },
      ).waitFor()
      await page.keyboard.press('Escape')
      expect(await persistedCrewEvents(id)).toMatchObject([
        { type: 'crew/routes-selected', data: { presetId: 'snapshot-routes' } },
        { type: 'crew/route-replaced', data: { role: 'worker', route: REPLACEMENT_ROUTE } },
      ])
      expect(tripwire.pageErrors).toEqual([])
    } finally {
      releaseReplacement.resolve(undefined)
      try {
        if (page !== undefined) {
          await page.unroute('**/api/crewFormation/replaceRole').catch(() => undefined)
          await page.unroute('**/api/crewFormation/view').catch(() => undefined)
          await page.close()
        }
      } finally {
        await handle.dispose()
      }
    }
  })

  it('confirms the same default route without recorded routes and records only the confirmation', async () => {
    const handle = await createCrew('crew-header-confirm-route')
    const id = handle.agent.session.id
    const resolution = scaffold.ctx.subagentRouteSettings.resolutionOf('subagent-worker-route-settings')
    if (resolution === undefined) throw new Error('Crew header scenario has no worker route resolution')
    const current = resolution.current()
    // A terminal route failure blocks the worker even though this Session never
    // recorded a combination. Confirmation must clear that block without
    // inventing a route selection or replacement.
    handle.agent.session.append('crew/route-failed', { role: 'worker', route: current, code: 'QUOTA' })
    let page: Page | undefined
    const confirmationRequested = Promise.withResolvers<undefined>()
    const releaseConfirmation = Promise.withResolvers<undefined>()
    try {
      page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'en-US' })
      const tripwire = watchConsole(page)
      await openSession(page, id)
      const chip = page.getByRole('button', { name: DEFAULTS_LABEL, exact: true })
      await waitForChip(page, chip, tripwire)
      await chip.click()
      await page.getByRole('menuitem', { name: 'Confirm this route is usable again', exact: true }).click()

      const dialog = page.getByRole('dialog', { name: 'Confirm a Crew role route', exact: true })
      const confirm = dialog.getByRole('button', { name: 'Confirm this route is usable again', exact: true })
      await confirm.waitFor()
      expect(await confirm.isEnabled()).toBe(true)
      expect(await dialog.evaluate(element => element.contains(document.activeElement))).toBe(true)
      await page.route('**/api/crewFormation/confirmRoleRoute', async (route) => {
        confirmationRequested.resolve(undefined)
        await releaseConfirmation.promise
        await route.continue()
      }, { times: 1 })
      await confirm.focus()
      await confirm.click()
      await confirmationRequested.promise

      const running = dialog.getByRole('button', { name: 'Confirming…', exact: true })
      await running.waitFor()
      expect(await running.isDisabled()).toBe(true)
      expect(await dialog.getByRole('button', { name: 'Cancel', exact: true }).last().isDisabled()).toBe(true)
      expect(await dialog.getByLabel('Role to change', { exact: true }).isDisabled()).toBe(true)
      expect(await dialog.evaluate(element => element.contains(document.activeElement))).toBe(true)
      releaseConfirmation.resolve(undefined)
      await dialog.waitFor({ state: 'detached' })

      await page.getByRole('img', { name: DEFAULTS_LABEL, exact: true }).waitFor()
      expect(await page.getByRole('button', { name: DEFAULTS_LABEL, exact: true }).count()).toBe(0)
      expect(resolution.current()).toEqual(current)
      expect(await persistedCrewEvents(id)).toMatchObject([
        { type: 'crew/route-failed', data: { role: 'worker', route: current, code: 'QUOTA' } },
        { type: 'crew/route-confirmed', data: { role: 'worker' } },
      ])
      expect(tripwire.pageErrors).toEqual([])
    } finally {
      releaseConfirmation.resolve(undefined)
      try {
        if (page !== undefined) {
          await page.unroute('**/api/crewFormation/confirmRoleRoute').catch(() => undefined)
          await page.close()
        }
      } finally {
        await handle.dispose()
      }
    }
  })
})
