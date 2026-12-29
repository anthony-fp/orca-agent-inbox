// What needs the user in one inbox view (docs/orca-features-spec.md, part 1). Pure: the view is typed by shape,
// so this file loads without Orca's typings.
type Rows = { id: string }[]
type Section = { waiting: boolean; questions: Rows; tasks: Rows; snoozed: Record<string, number> }

export type Needs = { agents: number; questions: number; tasks: number }
/** The chats the view leaves out: how many have an open row, what they need, and when the first snooze among them ends. */
export type MoreChats = Needs & { chats: number; wakeAt: number | null }

/** False while the row's snooze runs. */
export const isAwake = (section: Pick<Section, 'snoozed'>, id: string, now: number): boolean => !((section.snoozed[id] ?? 0) > now)

/** Counts the agents that wait in their terminal, and the open questions and tasks that are not snoozed. */
export function needsOf(view: { sections: Section[]; others: { waiting: boolean }[]; moreChats?: Needs }, now: number): Needs {
  const awake = (rows: (s: Section) => Rows) => view.sections.reduce((n, s) => n + rows(s).filter(r => isAwake(s, r.id, now)).length, 0)
  const more = view.moreChats ?? { agents: 0, questions: 0, tasks: 0 }
  return {
    agents: [...view.sections, ...view.others].filter(a => a.waiting).length + more.agents,
    questions: awake(s => s.questions) + more.questions,
    tasks: awake(s => s.tasks) + more.tasks,
  }
}

export const total = (needs: Needs): number => needs.agents + needs.questions + needs.tasks

/** "2 agents need you · 3 questions · 1 task", without its zero parts. Null when nothing needs the user. */
export function headline({ agents, questions, tasks }: Needs): string | null {
  const parts = [
    agents > 0 && (agents === 1 ? '1 agent needs you' : `${agents} agents need you`),
    questions > 0 && (questions === 1 ? '1 question' : `${questions} questions`),
    tasks > 0 && (tasks === 1 ? '1 task' : `${tasks} tasks`),
  ].filter(Boolean)
  return parts.length > 0 ? parts.join(' · ') : null
}
