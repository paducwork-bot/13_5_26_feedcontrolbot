export type TelegramBotEnv = {
  BOT_TOKEN: string;
};

export async function callTelegramApi(
  env: TelegramBotEnv,
  method: string,
  payload: object,
  fallbackError?: string,
) {
  const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await response.json<any>();
  if (!data.ok) {
    throw new Error(fallbackError ?? (data.description || `Telegram ${method} failed`));
  }
  return data.result;
}
