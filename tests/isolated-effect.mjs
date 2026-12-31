// Deliberately ignores cancellation and blocks its own event loop. The
// controller must terminate the thread before this late external action.
export default async function perform({ url, block }, context) {
  await fetch(url + "/started", { method: "POST" });
  if (block) {
    const end = Date.now() + 1800;
    while (Date.now() < end) {}
  }
  await fetch(url + "/sent", {
    method: "POST",
    headers: { "Idempotency-Key": context.idempotencyKey },
  });
  return context.idempotencyKey;
}
