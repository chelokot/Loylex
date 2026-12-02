import { Database } from "bun:sqlite";

export abstract class StateConnection {
  readonly connection: Database;

  constructor(path: string) {
    this.connection = new Database(path, { create: true, strict: true });
    this.connection.exec("PRAGMA busy_timeout = 10000");
    this.connection.exec("PRAGMA journal_mode = WAL");
    this.connection.exec("PRAGMA foreign_keys = ON");
    this.connection.exec("PRAGMA synchronous = FULL");
    this.migrate();
  }

  close(): void {
    this.connection.close();
  }

  protected abstract migrate(): void;
}
