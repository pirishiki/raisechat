import type { ChannelMembers, Person } from '../api/channels.ts'
import { keptAfterRead, mergeKept, type Kept, type KeptPhase } from '../lib/keptRows.ts'
import type { LoadFailure } from '../lib/messages.ts'

// 招待の窓の中身（L-203 の K6・K7。画面設計書 S-05「招待の窓の行」）。
// この窓で「招待する」を押した人の行は、窓を閉じるまで同じ場所に残し、文だけを替える。

export type InviteState =
  | { status: 'loading' }
  | { status: 'error'; failure: LoadFailure }
  | { status: 'ready'; list: ChannelMembers; rows: readonly Person[]; kept: ReadonlyMap<number, Kept> }

export type InviteEvent =
  | { type: 'loading' }
  | { type: 'unread'; failure: LoadFailure }
  // startedAt・at は、窓の中の出来事の番号（読み始めた時・結果が分かった時）。
  | { type: 'read'; list: ChannelMembers; startedAt: number }
  | { type: 'press'; person: Person }
  | { type: 'settled'; person: Person; phase: Exclude<KeptPhase, 'waiting'>; at: number }

export function inviteReducer(state: InviteState, event: InviteEvent): InviteState {
  switch (event.type) {
    case 'loading':
      return { status: 'loading' }
    case 'unread':
      // 前に読めた一覧があれば、それを出し続ける。
      return state.status === 'ready' ? state : { status: 'error', failure: event.failure }
    case 'read': {
      const { list, startedAt } = event
      const before = state.status === 'ready' ? state : null
      const kept = keptAfterRead(before?.kept ?? new Map(), startedAt, (id) => list.candidates.some((p) => p.id === id))
      return { status: 'ready', list, kept, rows: mergeKept(before?.rows ?? [], list.candidates, (id) => kept.has(id)) }
    }
    case 'press':
      return state.status === 'ready' ? { ...state, kept: new Map(state.kept).set(event.person.id, { phase: 'waiting', at: 0 }) } : state
    case 'settled': {
      const { person, phase, at } = event
      if (state.status !== 'ready') {
        return state
      }
      const list =
        phase === 'done'
          ? {
              members: state.list.members.some((m) => m.id === person.id) ? state.list.members : [...state.list.members, person],
              candidates: state.list.candidates.filter((c) => c.id !== person.id),
            }
          : state.list
      return { ...state, list, kept: new Map(state.kept).set(person.id, { phase, at }) }
    }
  }
}

export const INVITE_TEXT = { invite: '招待する', waiting: '招待しています…', invited: '招待しました', already: '入っています', cannot: '招待できません' }
export type InviteShape = keyof typeof INVITE_TEXT

// 行の形。「招待する」のほかは押せない。返事を待つ間は、一覧がどう変わっても「招待しています…」のまま（Q-1070）。
export function inviteShape(state: Extract<InviteState, { status: 'ready' }>, id: number): InviteShape {
  const phase = state.kept.get(id)?.phase
  if (phase === 'waiting') return 'waiting'
  if (phase === 'done') return 'invited'
  if (phase === 'gone') return 'cannot'
  // できなかったが、ほかの人が招待した・本当はできていた。どちらか分からないので、「招待しました」と言わない（Q-1095）。
  return state.list.members.some((m) => m.id === id) ? 'already' : 'invite'
}

// 「入っている人」に並べる人。この窓で押した人は、下の行に残しているので足さない（上に足すと、押す行が下がる）。
export const membersShown = (state: Extract<InviteState, { status: 'ready' }>): Person[] => state.list.members.filter((m) => !state.kept.has(m.id))
