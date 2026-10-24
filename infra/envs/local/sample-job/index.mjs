// A job for local development: logs its input and returns it.
export const handler = async (event) => {
  console.log(JSON.stringify({ message: "sample job ran", event }));
  return { ok: true, input: event };
};
