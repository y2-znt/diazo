/* Node has it since 22.5; our @types/node is older */
declare module 'node:sqlite' {
  export class DatabaseSync {
    constructor(path: string)
    exec(sql: string): void
    close(): void
  }
}
