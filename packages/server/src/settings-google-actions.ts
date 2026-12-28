import { randomBytes } from "node:crypto";
import { GoogleConnection } from "./google/connection.js";
import type { GoogleEndpoints } from "./google/endpoints.js";
import { GoogleConnectorError } from "./google/interfaces.js";
import { gmailSetupGuide, type GmailSetupPart } from "./google/setup-guide.js";
import { googleReturnAddress } from "./settings-google-address.js";
import { checkedClientId } from "./settings-google-fields.js";
import { GoogleSignInDesk } from "./settings-google-sign-in.js";
import { GOOGLE_UNREADABLE, googleStores, type GoogleSectionStore } from "./settings-google-stores.js";
import { previewGoogleTest, sendGoogleTest, type GoogleTestDeps } from "./settings-google-test-email.js";
import { SettingsError, type SettingsActionContext } from "./settings-section.js";
import type { GoogleSettings } from "./settings-google-stores.js";

export interface GoogleActionOptions {
  endpoints: GoogleEndpoints;
  publicUrl: string | undefined;
  fetch: typeof globalThis.fetch;
  now: () => number;
}

type Context = Pick<SettingsActionContext<GoogleSettings>, "store" | "input" | "actor">;

const CLIENT_SAVE_ATTEMPTS = 5;
const NOT_THIS_BROWSER = "That sign-in was not finished in time, was already used, or was started somewhere else. Choose Connect to start again.";
const END_IT_YOURSELF = "Google could not be asked to end the old access. Remove this app yourself on the Linked apps page of your Google Account.";

/**
 * An outcome the owner reads on the section itself. It is an answer and not an
 * error, because the connection may have changed and the screen must follow.
 */
async function told<T extends object>(work: () => Promise<T>): Promise<T | { ok: false; message: string }> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof GoogleConnectorError || error instanceof SettingsError && error.status === 409) {
      return { ok: false, message: error.message };
    }
    throw error;
  }
}

const shownPart = ({ title, body, link }: GmailSetupPart): Omit<GmailSetupPart, "sources" | "unverified"> =>
  ({ title, body, ...(link ? { link } : {}) });

function shownGuide(redirectUri: string): object {
  const { steps, otherWay, notes } = gmailSetupGuide({ redirectUri });
  return {
    steps: steps.map(shownPart),
    other_way: { title: otherWay.title, intro: otherWay.intro, steps: otherWay.steps.map(shownPart) },
    notes: notes.map(shownPart)
  };
}

async function unreadable(store: GoogleSectionStore): Promise<string[]> {
  const readings = await Promise.all(["refresh_token", "signing_key"].map(async (name) => ({ name, ...await store.readSecret(name) })));
  return readings.filter(({ state }) => state === "unreadable").map(({ name }) => name);
}

/** The section's buttons and its callback, sharing one connection for as long as the server runs. */
export class GoogleActions {
  private readonly options: GoogleActionOptions;
  private readonly desk: GoogleSignInDesk;
  private held: GoogleConnection | undefined;

  public constructor(options: GoogleActionOptions) {
    this.options = options;
    this.desk = new GoogleSignInDesk(options.now);
  }

  private connection(store: GoogleSectionStore): GoogleConnection {
    if (!this.held) {
      const { secrets, gmail } = googleStores(store);
      const { endpoints, fetch, now } = this.options;
      this.held = new GoogleConnection({ secrets, settings: gmail, endpoints, fetch, now });
    }
    return this.held;
  }

  private testDeps(store: GoogleSectionStore): GoogleTestDeps {
    return { connection: this.connection(store), store, fetch: this.options.fetch, now: this.options.now };
  }

  /** The address to register at Google and the steps around it, or why there is none yet. */
  public async prepare({ input }: Context): Promise<object> {
    const address = googleReturnAddress(this.options.publicUrl, input["page"]);
    return { address, ...(address.ok ? { guide: shownGuide(address.uri) } : {}) };
  }

  /**
   * A different client ID ends the connection first, here and at Google, and
   * any sign-in still under way. If another server stores a connection just
   * before the new ID is stored, that one is ended too, and the save tried again.
   */
  public async saveClient({ store, input }: Context): Promise<object> {
    const clientId = checkedClientId(input["client_id"]);
    let ended: string | undefined;
    for (let attempt = 0; attempt < CLIENT_SAVE_ATTEMPTS; attempt += 1) {
      const { client_id: previous, connection } = await store.values();
      if (previous === clientId) return { ok: true, message: ["Saved.", ended].filter(Boolean).join(" ") };
      await this.refuseUnreadable(store);
      if (connection) ended = await this.end(store);
      else this.connection(store).cancelSignIns();
      const saved = await store.change(({ values }) => values.connection
        ? {}
        : { values: { ...values, client_id: clientId }, secrets: { refresh_token: null } });
      if (saved.client_id === clientId) {
        return { ok: true, message: ["Saved.", ended, previous ? "Save the client secret that belongs to this client ID too." : undefined].filter(Boolean).join(" ") };
      }
    }
    throw new SettingsError("Google was connected somewhere else at the same moment. Try again.", "settings_conflict", 409);
  }

  /** Starts the sign-in. The binding stays in the browser tab, and only that tab can finish. */
  public async connect({ store, input, actor }: Context): Promise<{ url: string; binding: string }> {
    const address = googleReturnAddress(this.options.publicUrl, input["page"]);
    if (!address.ok) throw new SettingsError(`${address.problem} ${address.fix}`);
    await this.refuseUnreadable(store);
    const binding = randomBytes(32).toString("base64url");
    const started = await this.connection(store).begin({ redirect_uri: address.uri, binding: `${actor} ${binding}` });
    this.desk.start({
      state: new URL(started.url).searchParams.get("state") ?? "",
      binding: `${actor} ${binding}`,
      expiresAt: Date.parse(started.expires_at)
    });
    return { url: started.url, binding };
  }

  /** The public callback. It must not throw, read the database or ask Google anything. */
  public arrive(query: URLSearchParams): void {
    this.desk.arrive(query);
  }

  public finish({ store, input, actor }: Context): Promise<object> {
    return told(async () => {
      const binding = `${actor} ${typeof input["binding"] === "string" ? input["binding"] : ""}`;
      const answer = this.desk.take(binding);
      if (!answer) return { ok: false, message: NOT_THIS_BROWSER };
      const { email, notice } = await this.connection(store).complete({ ...answer, binding });
      return { ok: true, message: [`Connected as ${email}.`, notice].filter(Boolean).join(" ") };
    });
  }

  public disconnect({ store, input }: Context): Promise<object> {
    return input["start_again"] === true ? this.startAgain(store) : this.disconnectReadable(store);
  }

  private async disconnectReadable(store: GoogleSectionStore): Promise<object> {
    await this.refuseUnreadable(store);
    return told(async () => ({ ok: true, message: await this.end(store) }));
  }

  /** Removes only what cannot be read, and then the connection it belonged to. The owner has confirmed this. */
  private startAgain(store: GoogleSectionStore): Promise<object> {
    return told(async () => {
      const lost = await unreadable(store);
      await store.change(({ secrets }) => ({
        secrets: Object.fromEntries(["refresh_token", "signing_key"].filter((name) => secrets[name] === "unreadable").map((name) => [name, null]))
      }));
      const ended = await this.end(store);
      return { ok: true, message: lost.includes("refresh_token") ? `${ended} ${END_IT_YOURSELF}` : ended };
    });
  }

  private async end(store: GoogleSectionStore): Promise<string> {
    const email = (await store.values()).connection?.email;
    const { notice } = await this.connection(store).disconnect();
    return [email ? `${email} is disconnected.` : "Google is disconnected.", notice].filter(Boolean).join(" ");
  }

  private async refuseUnreadable(store: GoogleSectionStore): Promise<void> {
    if ((await unreadable(store)).length > 0) {
      throw new SettingsError(`${GOOGLE_UNREADABLE.message} ${GOOGLE_UNREADABLE.fix}`, "google_unreadable", 409);
    }
  }

  public previewTest({ store }: Context): Promise<object> {
    return told(async () => {
      await this.refuseUnreadable(store);
      return { ok: true, email: await previewGoogleTest(this.testDeps(store)) };
    });
  }

  public sendTest({ store, input }: Context): Promise<object> {
    return told(() => sendGoogleTest(this.testDeps(store), input));
  }
}
