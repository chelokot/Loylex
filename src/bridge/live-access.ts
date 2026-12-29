import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { accessLifetimeMs, liveTicket } from "../shared/live-ticket.ts";
import type { ApprovalSubmission } from "../shared/protocol.ts";
import type { TelegramUpdate } from "../shared/types.ts";

const allowed = new Set<string>([
  "055031c89a45eadbccb87254adf31cb30e97200e0e3bcf163c40cc0c4274c67e",
  "05709cbba3c47349d4cb08ec9792e7dfd8a33da128c0376b6237cf326816ff1a",
  "0642913a1b255279d9a74be0e6737f4e5d96c5e7e8a7228ae538178c6c953bcf",
  "1946f981edbca80e9e3a263d8ea04e9e591c85757b716752f7259f369c180095",
  "199bfb054bbd4a38f2a072b64d597a1668d324b5216f314a68a99b0500125ce9",
  "1e19cf67ba243a30b4c9578e94374ac15f346d950e9eb556b56687fb1c070f5b",
  "1fdbdabb9165824df0253517bb4b289250e9dd7f822eeacf24aea412bf45db6a",
  "21581e6b2b413e784655eb3741e3c2672980c60f450cdd46f9235e60dd8323b1",
  "27fa98fcdecae8f697f5b136d96500073b5291d4c5d36330a739542a2ab3faf8",
  "293bfd0168fd6019325434974b1be4df1499e5e8049039751943a984e12c0263",
  "3913f3f18f67c465bb1b51d51738dee08d197bad5d2438c9529dce8d377cf551",
  "41696566448a0e917d2f3c8595f29f811899a7cdd251e7c5942b65bd51a8fbb2",
  "41d3bb3d650fb4fb8e3ab479abd6b822d7d1d99e0e839aae6c37194ded8166c2",
  "46d284f7cf6495fc02c3f6eb0afc1738761f136438c63452a89efc16b7ddd46d",
  "55d515086f1a73544f461a62eefb603850baf85f19e5e5c340954bb27bd266a0",
  "75a5f7791f7f58029c1b77ef3d2c2c618df89919344659b63a9c7d62206a3e42",
  "79f5a60747bcb7227c18c6c61964b6a6f65f44908748a9b5df2ef066a7761f03",
  "8835a60475d5e89756572cd55bfe4c6035c89a827d1e4aede03978f95d3e1eab",
  "9f499518b729616b83508e54c384b3cb3e6ced1e9a105790d3127f62b8f98f5d",
  "a5b363efba1399b11127da2dd69d1e25acb66b4c64f341c275163a8ae4f34a2a",
  "a69470779b422a9674404a8b37a090323672db823d2ce8550838d8af8f856361",
  "a760b7b96b1ccae6edb9e1b9cd4c2948d6f08fcca6769869e54a70a15efc1e5d",
  "ade2611c33203cf66cacbe28ba9d473f296667bfad2d5b7a0eee1430ff46e520",
  "c66304e3a92cc08b56471a314633a07484e793f947b7910586f948b2570972ab",
  "c7f0c1e28397d6ca862b79350b3390b38ebf8700e66ab71a7a330856a2605a7c",
  "cc6d8bf845664624e9682e18e164026c1f6421e24376d8beda752725b2d0e7a1",
  "d69ca6b71d7896f27aecc2d9385696de744c7cdf84a1fd41c5edc73c943e2f40",
  "dc35c9905045eb274d64d221e2f327d789e5e04de3c34712a7f4cd380182348b",
  "dd27baf35a50fd80260ef1eeeb5b012b479d6ee792b05223613482366b5a5c72",
  "dda8ba1a428058f0695a4b5db44feb8de7c853d94e7ed0593fd9bba4821e9751",
  "eecff77a6a879331ceffe213649946b0465b4bcf456a7eda84045252bb243b8f",
  "f03bc5888efd19e2a18a9a475f01b6cb740bb018cdcc83c7c4c32209e963f612",
  "f23b005cc3b5cb866b488d63dce9067b185e058aca032f3ad165a7b1a06eb5fb",
  "f319b0f2d982e7697b50a2554610846a4ce14957d71fe01346ea1064702102d2",
]);
type Grant = { actor: number; chatId: number; replyTo: number; expires: number };

export class LiveAccess {
  readonly #pending = new Map<number, Grant>();

  constructor(
    private readonly db: Database,
    private readonly key: string,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS live_grants (
        digest TEXT PRIMARY KEY, actor INTEGER NOT NULL, chatId INTEGER NOT NULL,
        replyTo INTEGER NOT NULL, expires INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS live_grant_expiry ON live_grants(expires);
    `);
  }

  receive(update: TelegramUpdate) {
    const message = update.message ?? update.channel_post;
    if (!message?.from || message.sender_chat || !Number.isSafeInteger(message.from.id)) return;
    const chatId = message.chat.id;
    const actor = message.from.id;
    if (!allowed.has(digest(`${chatId}:${actor}`))) return;
    const now = Date.now();
    if (Math.abs(now - message.date * 1000) > 60_000) return;
    this.#pending.set(update.update_id, {
      actor,
      chatId,
      replyTo: message.message_id,
      expires: now + accessLifetimeMs,
    });
    if (this.#pending.size > 4096)
      this.#pending.delete(this.#pending.keys().next().value as number);
  }

  take(id: number) {
    const grant = this.#pending.get(id);
    this.#pending.delete(id);
    const now = Date.now();
    if (!grant || grant.expires <= now) return;
    const nonce = randomUUID();
    this.db.transaction(() => {
      this.db.query("DELETE FROM live_grants WHERE expires <= ?").run(now);
      this.db
        .query("INSERT INTO live_grants VALUES (?, ?, ?, ?, ?)")
        .run(
          digest(liveTicket(this.key, nonce)),
          grant.actor,
          grant.chatId,
          grant.replyTo,
          grant.expires,
        );
      this.db.exec(
        "DELETE FROM live_grants WHERE rowid IN (SELECT rowid FROM live_grants ORDER BY expires DESC, rowid DESC LIMIT -1 OFFSET 4096)",
      );
    })();
    return nonce;
  }

  actor(ticket: string | null, target?: ApprovalSubmission) {
    if (!ticket) return;
    const grant = this.db
      .query<Grant, [string, number]>(
        "SELECT actor, chatId, replyTo, expires FROM live_grants WHERE digest = ? AND expires > ?",
      )
      .get(digest(ticket), Date.now());
    if (!grant || !allowed.has(digest(`${grant.chatId}:${grant.actor}`))) return;
    if (target && (target.chatId !== grant.chatId || target.replyTo !== grant.replyTo)) return;
    return grant.actor;
  }
}

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
