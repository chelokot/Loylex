import { StateSessionLog } from "./session-log.ts";

export class StateDatabase extends StateSessionLog {
  progressEnabled(userId: number | null): boolean {
    if (userId === null) return false;
    return (
      this.connection
        .query<{ enabled: number }, [number]>("SELECT enabled FROM user_progress WHERE user_id = ?")
        .get(userId)?.enabled === 1
    );
  }

  toggleProgress(userId: number): boolean {
    const row = this.connection
      .query<{ enabled: number }, [number]>(`
        INSERT INTO user_progress (user_id, enabled) VALUES (?, 1)
        ON CONFLICT(user_id) DO UPDATE SET enabled = 1 - enabled
        RETURNING enabled
      `)
      .get(userId);
    return row?.enabled === 1;
  }
}
