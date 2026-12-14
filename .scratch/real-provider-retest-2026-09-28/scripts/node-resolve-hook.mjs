import { register } from 'node:module'

// Node 24 strips TypeScript types; this hook only maps tsc-style relative
// `.js` imports back to their `.ts` sources for direct worktree execution.
register('../../../training/eval/lib/ts-resolve.ts', import.meta.url)
