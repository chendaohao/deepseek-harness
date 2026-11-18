/**
 * Agent-preset surface plugin, browser half — three surfaces over one roster:
 * a chip on the new-session screen for the session about to start, a
 * read-only label in the session header, and a settings section that lists
 * the roster (selection, the new-task default, a read-only view of each
 * declared composition, and the way into Creator mode).
 *
 * A running session keeps the composition it began with (the host switches a
 * session's preset only before its first turn). That is what splits
 * the choice from the display: the hero chip is before-the-fact, while the
 * header only reports what a session already runs. The default preset is
 * edited where the roster is visible — the settings section's "make default"
 * — so General settings carries no duplicate control for the same field.
 *
 * Coding Tools (General settings) hide PTC and Minimal from the hero menu
 * and Settings roster when off. Hidden saved defaults fall back to Standard;
 * the existing gate clears staged choices while existing sessions keep their composition.
 */

// Type-only: pulls the Session Controller service merge (ctx.sessions).
import type { SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { WeakMapWithValues } from '@deepseek-ai/dsh-util-values'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: pulls the ctx.remote merge and the forwarded-event key face
// (the settings invalidation rides the allowlist) into this program.
import type { ClientRemote } from '@deepseek-ai/dsh-api-remotes/client'
// Type-only: pulls the settings shell's SlotMap merge (the 'settings.section' entry).
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
// Type-only: pulls the Workspace UI navigation service merge (ctx.uiWorkspace).
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { AgentPresetLabel } from './AgentPresetLabel.tsx'
import { CreatePluginMenuItem } from './CreatePluginMenuItem.tsx'
import type { AgentPresetLabelInjected } from './AgentPresetLabel.tsx'
import { AgentPresetSeat } from './AgentPresetSeat.tsx'
import type { AgentPresetSeatInjected } from './AgentPresetSeat.tsx'
import { AgentPresetSection } from './AgentPresetSection.tsx'
import type { AgentPresetSectionInjected } from './AgentPresetSection.tsx'
import { AgentPresetSeatController, type AgentPresetApplyOutcome, type AgentPresetStage, type PresetCompanion } from './seat-store.ts'
import { CREW_ROUTE_PRESETS_NAMESPACE, CrewChoiceController, type CrewChoiceFailure } from './crew-choice.ts'
import { CrewRoutesViewController, type CrewRoutesState } from './crew-routes-view.ts'
import { CrewChoice } from './CrewChoice.tsx'
import type { CrewRouteRepairActions } from './CrewRouteRepairDialog.tsx'
import { AgentPresetSectionController } from './section-store.ts'
import { en, ja, es, fr, de, ru, pt, zh, type AgentPresetSettingsKey } from './locales.ts'
import { AGENT_PRESET_SETTINGS_NS, AgentPresetSettingsController } from './settings-store.ts'
import { analyticsMode } from './analytics.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Agent-preset surface copy. */
    'settings.agentPreset': AgentPresetSettingsKey
  }
}

export type { AgentPresetLabelInjected, AgentPresetLabelProps } from './AgentPresetLabel.tsx'
export type { AgentPresetSeatInjected, AgentPresetSeatProps } from './AgentPresetSeat.tsx'
export type { AgentPresetSectionInjected, AgentPresetSectionProps } from './AgentPresetSection.tsx'
export type { AgentPresetSeatState } from './seat-store.ts'
export type { AgentPresetSectionState, PresetView } from './section-store.ts'
export type { AgentPresetOption, AgentPresetSettingsState } from './settings-store.ts'
export { AGENT_PRESET_SETTINGS_NS, writeDefaultPreset } from './settings-store.ts'

/** Required services (cordis fiber inject). */
export const inject = [
  'slots', 'sessions', 'locale', 'remote', 'remote.session', 'remote.agentPresets', 'remote.settings', 'configForms',
]

/**
 * Mount the roster surfaces: hero chip, session-header label, settings section.
 * @param ctx - the browser plugin context.
 */
export function apply(ctx: ClientContext): void {
  const toolsSettings = ctx.configForms.get<{ enabled: boolean }>('ui-settings')
  const presetSettings = ctx.configForms.get(AGENT_PRESET_SETTINGS_NS)
  let active = true
  // Host preferences start at false before their first accepted document.
  const codingToolsDisabled = (): boolean => active
    && toolsSettings.getSnapshot().value?.enabled === false
  const controller = new AgentPresetSettingsController(ctx)
  // The crew bundle serves this namespace only in a profile that selects it, so
  // a deployment without the formation has no handle and the picker stays away.
  const crewChoiceCopy = (failure: CrewChoiceFailure): string => {
    const t = ctx.locale.bind('settings.agentPreset')
    switch (failure.reason) {
      case 'gone': return t('crewChoiceGone')
      case 'incomplete': return t('crewChoiceIncomplete')
      case 'unserved': return t('crewChoiceUnserved')
      case 'conflict':
        return failure.recorded === undefined
          ? t('crewChoiceConflict')
          : t('crewChoiceConflictNamed', { recorded: failure.recorded })
      case 'host': return t('crewChoiceRefused', { reason: failure.message })
    }
  }
  const crewChoice = new CrewChoiceController(
    ctx,
    ctx.configForms.get(CREW_ROUTE_PRESETS_NAMESPACE),
    crewChoiceCopy,
  )
  const staged: AgentPresetStage = { id: undefined, introduce: false }
  let choiceRequest = 0
  const seats = new WeakMapWithValues<SessionBinding, AgentPresetSeatController>()
  const boundSeatDisposers = new Set<() => Promise<void>>()
  ctx.effect(() => async () => {
    await Promise.all([...boundSeatDisposers].map(dispose => dispose()))
  }, 'ui-agent-preset: bound selections')
  // The crew combination picker joins the preset's per-session transaction, so
  // the combination and composition settle together before the first turn.
  // A deployment without the crew formation Remote answers unavailable and the
  // companion reports nothing, which is what keeps this plugin optional.
  const companions: readonly PresetCompanion[] = [{
    afterApply: async (sessionId, presetId) => {
      if (presetId !== 'crew') return undefined
      if (crewChoice.stage() === undefined) return undefined
      return await crewChoice.applyToSession(sessionId)
    },
    beforeSend: async (sessionId, presetId) => {
      if (presetId !== 'crew') return undefined
      return await crewChoice.applyDisplayedToSession(sessionId)
    },
  }]
  const unboundSeat = new AgentPresetSeatController(ctx, () => undefined, staged, companions)
  const seatFor = (binding: SessionBinding): AgentPresetSeatController => {
    const existing = seats.get(binding)
    if (existing !== undefined) return existing
    const seat = new AgentPresetSeatController(ctx, () => {
      if (ctx.sessions.binding(binding.sessionId) !== binding) return undefined
      const summary = ctx.sessions.list.getSnapshot().byId[binding.sessionId]
      return summary !== undefined
        && (ctx.sessions.retainInfo(binding.sessionId).getSnapshot().retainedBy.mainView ?? 0) > 0
        ? summary
        : undefined
    }, staged, companions)
    seats.set(binding, seat)
    const dispose = binding.ctx.effect(() => {
      const stop = ctx.sessions.list.subscribe(() => { void seat.apply() })
      return () => {
        stop()
        seats.delete(binding)
        boundSeatDisposers.delete(dispose)
      }
    }, 'ui-agent-preset: Provider binding')
    boundSeatDisposers.add(dispose)
    return seat
  }
  const section = new AgentPresetSectionController(ctx)
  // Turning Developer tools off clears the shared stage before any apply can compose it.
  const developerTools = ctx.configForms.developerTools.enabled
  ctx.effect(() => developerTools.subscribe(() => {
    if (developerTools.getSnapshot()) return
    staged.id = undefined
    staged.introduce = false
    void unboundSeat.apply()
    for (const seat of seats.values) void seat.apply()
  }), 'ui-agent-preset: Developer tools gate')
  const mainBlank = () => Object.values(ctx.sessions.list.getSnapshot().byId)
    .find((session) => {
      /* v8 ignore next -- retained source counts omit zero-valued entries. */
      return session.blank && (session.retainedBy.mainView ?? 0) > 0
    })
  const mainBlankSeat = (): AgentPresetSeatController | undefined => {
    const summary = mainBlank()
    const binding = summary === undefined ? undefined : ctx.sessions.binding(summary.id)
    return binding === undefined ? undefined : seatFor(binding)
  }

  ctx.effect(() => ctx.locale.register('settings.agentPreset', { zh, en, ja, es, fr, de, ru, pt }), 'ui-agent-preset: settings row dictionaries')

  ctx.effect(() => {
    let requested = 0
    let pending: Promise<void> | undefined
    // Settings invalidations may land while a correction is waiting on a
    // person's selection. Recheck once that work settles using the latest values.
    const reconcile = (): void => {
      requested++
      pending ??= Promise.resolve().then(async () => {
        try {
          for (;;) {
            const revision = requested
            await section.reconcileCodingTools(codingToolsDisabled)
            if (!active || requested === revision) return
          }
        } finally { pending = undefined }
      })
    }
    // The roster reflects live declarations and the default is a settings field, so
    // both an external settings edit and a reconnect can move this row.
    const refresh = (): void => {
      void controller.load()
      // The section reads the same roster and marks the same default, so a
      // change made from either surface converges both.
      if (section.store.getSnapshot().status !== 'idle') void section.load()
      void unboundSeat.load()
      for (const seat of seats.values) void seat.load()
      reconcile()
    }
    const disposers = [
      toolsSettings.subscribe(reconcile),
      presetSettings.subscribe(reconcile),
      ctx.remote.$on('settings/document-updated', (ns) => {
        if (ns !== AGENT_PRESET_SETTINGS_NS) return
        refresh()
      }),
      ctx.on('connection/reset', refresh),
    ]
    reconcile()
    return async () => {
      active = false
      for (const dispose of disposers) dispose()
      await pending
    }
  }, 'ui-agent-preset: settings refresh')

  // The settings section's conversational authoring entry: stage the
  // self-referential preset and land a new session on it. Bound inside the
  // conversation scope below (the seat and the session flow live there) and
  // unbound with it, so the section's face reads the current binding per
  // render and simply hides the button while no flow exists.
  let creatorDraft: (() => void) | undefined

  // The conversation send path awaits a staged pick through this root-level
  // service (read structurally via ctx.get, never imported): the seats live in
  // the conversation scope below and wire their pendingApply here, so a first
  // The send path awaits this gate and reads its settled outcome: a refused
  // preset must stop the first turn, so the conversation service carries the
  // seat's structured result instead of parsing error text. A collapsed flow
  // resets the wiring to a no-op.
  const seatGate: { pendingApply(): Promise<AgentPresetApplyOutcome> } = {
    pendingApply: () => Promise.resolve({ kind: 'unchanged' }),
  }
  ctx.provide('agentPresetSeat', seatGate)

  ctx.inject(['slots', 'conversation', 'sessions', 'uiWorkspace'], (scope: ClientContext) => {
    // The staged pick belongs to the blank Session this flow is about to hand
    // over to, which is the seat the chip's own apply would serve.
    seatGate.pendingApply = () => (mainBlankSeat() ?? unboundSeat).pendingApply()
    const seatInjected = (sessionId: SessionId | undefined): AgentPresetSeatInjected => {
      const binding = sessionId === undefined ? undefined : ctx.sessions.binding(sessionId)
      const seat = binding === undefined ? unboundSeat : seatFor(binding)
      return {
        hooks: { agentPresetSeat: seat.store, developerTools: ctx.configForms.developerTools.enabled },
        load: () => seat.load(),
        select: async (id: string) => {
          const state = seat.store.getSnapshot()
          const from = analyticsMode(state.current)
          const to = analyticsMode(id)
          const enabled = toolsSettings.getSnapshot().value?.enabled
          const outcome = await seat.select(id)
          // A bound pick counts once the Host applies it; an unbound pick counts when staged for the next Session.
          const accepted = outcome.kind === 'applied' || (outcome.kind === 'staged' && sessionId === undefined)
          if (accepted && from !== undefined && to !== undefined && to !== 'other' && from !== to && enabled !== undefined) {
            ctx.get('productAnalytics')?.track('agent_preset_switch', {
              switch_from: from, switch_to: to, code_work_view_enabled: enabled,
            })
          }
          return outcome.kind === 'refused' ? outcome.reason : undefined
        },
        dismissRefusal: (error) => { seat.dismissRefusal(error) },
        introduced: () => { seat.introduced() },
      }
    }

    // The header label reads what the session itself recorded, so each reading
    // belongs to one Provider binding: a second header on another session must
    // never share the first one's snapshot.
    const routeViews = new WeakMapWithValues<SessionBinding, CrewRoutesViewController>()
    const routeViewStops = new Set<() => Promise<void>>()
    const crewRoutesFor = (binding: SessionBinding): CrewRoutesViewController => {
      const existing = routeViews.get(binding)
      if (existing !== undefined) return existing
      const routes = new CrewRoutesViewController(ctx)
      routeViews.set(binding, routes)
      const stop = binding.ctx.effect(() => () => {
        routes.stop()
        routeViews.delete(binding)
        routeViewStops.delete(stop)
      }, 'ui-agent-preset: crew routes view')
      routeViewStops.add(stop)
      return routes
    }
    // Unloading the plugin ends every read it started, including the ones whose
    // binding outlives it; a late answer must not publish into a dead surface.
    scope.effect(() => async () => {
      await Promise.all([...routeViewStops].map(stop => stop()))
      routeViewStops.clear()
    }, 'ui-agent-preset: crew routes views')
    /** A session the list has not bound yet has nothing to read. */
    const unboundRoutes = createSnapshotStore<CrewRoutesState>({ status: 'loading' })
    const repairActions = (routes: Pick<CrewRoutesViewController, 'load'>, sessionId?: SessionId): CrewRouteRepairActions => ({
      loadCrewRouteCatalog: async () => {
        try {
          const result = await ctx.remote.session.modelCatalog()
          return result.ok
            ? { ok: true, value: result.value }
            : { ok: false, message: result.error.message }
        } catch (error: unknown) {
          return { ok: false, message: error instanceof Error ? error.message : String(error) }
        }
      },
      replaceCrewRole: async (role, route) => {
        const formation = ctx.get('remote.crewFormation') as ClientRemote['crewFormation'] | undefined
        if (formation === undefined || sessionId === undefined) {
          return { ok: false, message: ctx.locale.bind('settings.agentPreset')('crewRoutesUnavailableHint') }
        }
        try {
          const result = await formation.replaceRole(sessionId, role, route)
          if (!result.ok) return { ok: false, message: result.error.message }
          // Replacement never retries the failed child. Refresh the header from
          // the session record so the visible route and the next resume agree.
          await routes.load(sessionId)
          return { ok: true }
        } catch (error: unknown) {
          return { ok: false, message: error instanceof Error ? error.message : String(error) }
        }
      },
      confirmCrewRoleRoute: async (role) => {
        const formation = ctx.get('remote.crewFormation') as ClientRemote['crewFormation'] | undefined
        if (formation === undefined || sessionId === undefined) {
          return { ok: false, message: ctx.locale.bind('settings.agentPreset')('crewRoutesUnavailableHint') }
        }
        try {
          const result = await formation.confirmRoleRoute(sessionId, role)
          if (!result.ok) return { ok: false, message: result.error.message }
          // Confirmation clears the block without retrying the failed child.
          await routes.load(sessionId)
          return { ok: true }
        } catch (error: unknown) {
          return { ok: false, message: error instanceof Error ? error.message : String(error) }
        }
      },
    })

    const labelInjected = (sessionId: SessionId): AgentPresetLabelInjected => {
      const binding = ctx.sessions.binding(sessionId)
      if (binding === undefined) {
        return {
          hooks: { agentPresets: controller.store, crewRoutes: unboundRoutes },
          load: () => controller.load(),
          loadCrewRoutes: () => Promise.resolve(),
          ...repairActions({ load: () => Promise.resolve() }),
        }
      }
      const routes = crewRoutesFor(binding)
      return {
        hooks: { agentPresets: controller.store, crewRoutes: routes.store },
        load: () => controller.load(),
        loadCrewRoutes: () => routes.load(binding.sessionId),
        ...repairActions(routes, binding.sessionId),
      }
    }

    const startCreatorDraft = () => {
      // The Host composes the reused draft or new Session; the stage only drives the chip's display and introduction.
      // Navigation opens another blank when the main blank lists a different preset, so that blank is not staged.
      const listed = mainBlank()?.projectionValues?.agentPreset
      if (typeof listed !== 'string' || listed === 'cordis') (mainBlankSeat() ?? unboundSeat).stage('cordis', true)
      scope.uiWorkspace.startSession(undefined, { clearPreviousDraft: false, agentPreset: 'cordis' })
    }

    scope.effect(() => {
      creatorDraft = startCreatorDraft
      // The combination picker sits in the hero's compact options row, which
      // only exists once a session does — the same moment the chip's stage can
      // be applied, so the two controls never disagree about which session they
      // are configuring.
      const choice = scope.slots.inject('conversation.hero.options', () => scope.slots.register({
        name: 'conversation.hero.options',
        id: 'crew-model-combination',
        locale: 'settings.agentPreset',
        inject: () => ({
          hooks: { crewChoice: crewChoice.store, agentPresetSeat: (mainBlankSeat() ?? unboundSeat).store },
          load: () => crewChoice.load(),
          select: (id: string) => {
            const request = ++choiceRequest
            crewChoice.select(id)
            const session = mainBlank()
            if (session?.blank !== true || session.projectionValues?.agentPreset !== 'crew') return
            const seat = mainBlankSeat()
            if (seat?.blankSessionId() !== session.id) return
            // Re-enter the seat transaction when Crew is already composed: its
            // companion consumes this explicit choice and settles the send gate.
            // While the preset RPC is still landing, that original apply owns it.
            seat.stage('crew')
            void seat.apply().catch((error: unknown) => {
              if (!active || request !== choiceRequest) return
              const message = error instanceof Error ? error.message : String(error)
              crewChoice.store.set({ ...crewChoice.store.getSnapshot(), error: crewChoiceCopy({ reason: 'host', message }) })
            })
          },
        }),
      }, CrewChoice))
      const chip = scope.slots.register({
        name: 'conversation.hero.agentPreset',
        locale: 'settings.agentPreset',
        inject: seatInjected,
      }, AgentPresetSeat)
      const label = scope.slots.register({
        name: 'conversation.session.header.actions',
        id: 'agent-preset',
        // Static session context occupies the header's leading negative-order band.
        order: -10,
        locale: 'settings.agentPreset',
        inject: labelInjected,
      }, AgentPresetLabel)
      return () => {
        creatorDraft = undefined
        choiceRequest++
        // The seats died with this scope: the root-level gate returns to its
        // no-op so the send path never awaits a dead controller.
        seatGate.pendingApply = () => Promise.resolve({ kind: 'unchanged' })
        choice()
        chip()
        label()
      }
    }, 'ui-agent-preset: new-session chip and header label')

    scope.slots.inject('plugins.add.actions', () => scope.slots.register({
      name: 'plugins.add.actions',
      id: 'create-plugin',
      locale: 'settings.agentPreset',
      inject: () => ({
        hooks: { agentPresets: controller.store },
        load: () => controller.load(),
        startCreatorDraft,
      }),
    }, CreatePluginMenuItem))
  })

  /** Capture the exact blank Session one Settings action may update. */
  const captureBlankSessionSync = (): ((id: string) => Promise<string | undefined>) => {
    const summary = Object.values(ctx.sessions.list.getSnapshot().byId)
      .find(session => session.blank && (session.retainedBy.mainView ?? 0) > 0)
    const binding = summary === undefined ? undefined : ctx.sessions.binding(summary.id)
    const seat = binding === undefined ? undefined : seatFor(binding)
    const sessionId = seat?.blankSessionId()
    return async (id: string) => {
      if (seat === undefined || sessionId === undefined || binding === undefined
        || seats.get(binding) !== seat) return undefined
      return await seat.syncBlankSession(sessionId, id)
    }
  }

  const sectionInjected = (): AgentPresetSectionInjected => ({
    hooks: { agentPresetSection: section.store, developerTools: ctx.configForms.developerTools.enabled },
    load: () => section.load(),
    view: (id: string) => section.view(id),
    closeView: () => { section.closeView() },
    ...creatorDraft === undefined ? {} : { startCreatorDraft: creatorDraft },
    makeDefault: (id: string) => section.makeDefault(id, captureBlankSessionSync()),
  })

  // Ordered after Models: choosing a model is routine, and composing an
  // agent is the deployment-shaping act behind it.
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'agent-presets',
    order: 20,
    label: () => ctx.locale.bind('settings.agentPreset')('nav'),
    locale: 'settings.agentPreset',
    inject: sectionInjected,
  }, AgentPresetSection))
}
