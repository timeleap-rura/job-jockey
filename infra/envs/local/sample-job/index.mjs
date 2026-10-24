// A job for local development and e2e: logs what it got and returns its input. `sleepSeconds` in
// the input makes it run that long; `fail: true` makes it throw.
export const handler = async (event) => {
  console.log(JSON.stringify({ message: "sample job ran", event }));
  const { sleepSeconds = 0, fail = false } = event.input ?? {};
  await new Promise((resolve) => setTimeout(resolve, sleepSeconds * 1000));
  if (fail) throw new Error("sample job failed as asked");
  return { ok: true, input: event.input };
};
