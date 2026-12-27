import { SettingsCard } from "../controls.js";
import { TextField } from "../TextField.js";
import type { SectionProps } from "../types.js";
import { limitFrom, sentLine, type GoogleInfo, type GoogleValues } from "./google.js";

export function SenderCard({ info, values, save }: SectionProps & { info: GoogleInfo; values: GoogleValues }) {
  const text = (name: keyof GoogleValues) => (value: string) => save({ values: { [name]: value.trim() } });
  return (
    <SettingsCard title="Your emails">
      <TextField
        helper="People see this name as the sender. Usually the restaurant's name."
        label="Sender name"
        onSave={text("sender_name")}
        value={values.sender_name ?? ""}
      />
      <TextField
        helper="Printed at the bottom of your emails. Marketing emails will need it."
        label="Postal address"
        onSave={text("postal_address")}
        value={values.postal_address ?? ""}
      />
      <TextField
        helper="For links in emails to guests, once those are available. Nothing uses it yet. It has to start with https:// and work outside the restaurant."
        label="Public address of this server"
        onSave={text("public_url")}
        placeholder={info.server_public_url ?? "https://rewards.your-restaurant.com"}
        type="url"
        value={values.public_url ?? ""}
      />
      <TextField
        helper={`${sentLine(info)} Leave it empty for 100. Google itself allows 500 a day from a personal account and 2,000 from a paid Workspace account, and your own email counts too.`}
        label="Emails a day, at most"
        onSave={async (value) => save({ values: { daily_limit: limitFrom(value) } })}
        placeholder="100"
        value={values.daily_limit?.toString() ?? ""}
      />
    </SettingsCard>
  );
}
