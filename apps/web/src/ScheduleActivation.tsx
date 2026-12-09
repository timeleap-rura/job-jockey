// Turning a disabled schedule on for a while, for the schedules whose config allows it
// (activation.maxMinutes), and stopping it early. The definition does not change; the schedule
// stops on its own when the activation ends (docs/design.md §4).
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { useCanExecute, useConsole, useNow } from "./components.tsx";
import type { Schedule, ScheduleOwner } from "./data.ts";
import { formatClock, formatTime, ms } from "./format.ts";

type Props = { owner: ScheduleOwner; schedule: Schedule };

export function ScheduleActivation({ owner, schedule }: Props) {
  // The page may stay open past the end, so the time decides (the clock ticks while there is one).
  const now = useNow(schedule.activeUntil !== undefined);
  if ((ms(schedule.activeUntil) ?? 0) > now) return <Active owner={owner} schedule={schedule} />;
  const max = schedule.activationMaxMinutes;
  if (schedule.enabled || max === undefined) return "—";
  return <ActivateForm owner={owner} schedule={schedule} max={max} />;
}

// A change to the schedule's activation, after which the job or pipeline page reads its schedules
// again.
function useActivationChange<T>(owner: ScheduleOwner, change: (arg: T) => Promise<Schedule>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: change,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: [owner.kind, owner.name] }),
  });
}

function Active({ owner, schedule }: Props) {
  const { api } = useConsole();
  const canExecute = useCanExecute();
  const stop = useActivationChange(owner, () => api.stopScheduleActivation(owner, schedule.name));
  const confirmStop = () => {
    if (window.confirm(`Stop ${schedule.name} now? It goes back to disabled.`)) stop.mutate();
  };
  return (
    <div className="activation">
      <span title={`${formatTime(schedule.activeUntil)}, by ${schedule.activatedBy ?? "?"}`}>
        active until {formatClock(schedule.activeUntil)}
      </span>
      {canExecute && (
        <button type="button" className="danger" disabled={stop.isPending} onClick={confirmStop}>
          Stop
        </button>
      )}
      <Failure message={stop.error?.message} />
    </div>
  );
}

function ActivateForm({ owner, schedule, max }: Props & { max: number }) {
  const { api } = useConsole();
  const canExecute = useCanExecute();
  const [minutes, setMinutes] = useState(() => String(max));
  const [invalid, setInvalid] = useState<string | null>(null);
  const activate = useActivationChange(owner, (m: number) =>
    api.activateSchedule(owner, schedule.name, m),
  );
  if (!canExecute) return <span className="muted">up to {max} minutes</span>;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const m = Number(minutes);
    if (!Number.isInteger(m) || m < 1 || m > max) {
      setInvalid(`Minutes must be a whole number from 1 to ${max}.`);
      return;
    }
    setInvalid(null);
    activate.mutate(m);
  };
  return (
    <form className="activation" onSubmit={submit}>
      <label>
        Minutes (up to {max})
        <input
          type="number"
          min={1}
          max={max}
          value={minutes}
          onChange={(e) => setMinutes(e.target.value)}
        />
      </label>
      <button type="submit" disabled={activate.isPending}>
        {activate.isPending ? "Activating…" : "Activate"}
      </button>
      <Failure message={invalid ?? activate.error?.message} />
    </form>
  );
}

const Failure = ({ message }: { message: string | undefined }) =>
  message ? (
    <p role="alert" className="error">
      {message}
    </p>
  ) : null;
