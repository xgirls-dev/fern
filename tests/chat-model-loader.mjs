export function chatModelLoader(page) {
  return page.getByRole("dialog", { name: "Chat model loader", exact: true });
}

export async function useChatModelOnNextReply(page) {
  await chatModelLoader(page).getByRole("button", { name: /^Use (in chat|on next reply)$/ }).click();
}

export function configureChatModel(page, name) {
  return chatModelLoader(page).getByRole("button", { name: `Configure ${name}`, exact: true }).click();
}

export async function chooseChatModel(page, name) {
  await configureChatModel(page, name);
  await useChatModelOnNextReply(page);
}
