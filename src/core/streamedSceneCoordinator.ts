import { createMotionSignal, type MotionState } from "./motionSignal";
import type { StreamedWorkInputs, StreamedWorkMember } from "./streamedMember";

export type StreamedMemberRegistrationOptions = {
  readonly id?: string;
  readonly active?: boolean;
};

export type StreamedWorkRegistration = {
  setActive(active: boolean): void;
  release(): void;
};

export type StreamedSceneCoordinatorStats = {
  readonly motion: MotionState;
  readonly workPending: boolean;
  readonly uploadsPending: boolean;
  readonly members: readonly {
    readonly id: string | null;
    readonly active: boolean;
    readonly work: StreamedWorkInputs;
  }[];
};

type Entry = {
  readonly id: string | null;
  readonly member: StreamedWorkMember;
  active: boolean;
};

export const createStreamedSceneCoordinator = (
  scheduleRender: () => void,
  uploadsPending: () => boolean,
) => {
  const members = new Set<Entry>();
  const motion = createMotionSignal();
  return {
    registerWork(
      member: StreamedWorkMember,
      options: StreamedMemberRegistrationOptions = {},
    ): StreamedWorkRegistration {
      const entry: Entry = {
        id: options.id ?? null,
        active: options.active ?? true,
        member,
      };
      members.add(entry);
      member.setActive(entry.active);
      if (entry.active && motion.state().held) member.beginInteraction();
      return {
        setActive(active) {
          if (!members.has(entry) || entry.active === active) return;
          entry.active = active;
          member.setActive(active);
          if (motion.state().held) {
            if (active) member.beginInteraction();
            else member.endInteraction();
          }
          scheduleRender();
        },
        release() {
          if (!members.delete(entry)) return;
          member.dispose();
          scheduleRender();
        },
      };
    },
    cameraChanged: motion.cameraChanged,
    motion: motion.state,
    beginInteraction() {
      const wasHeld = motion.state().held;
      motion.begin();
      if (!wasHeld) {
        for (const { active, member } of members)
          if (active) member.beginInteraction();
      }
      scheduleRender();
    },
    endInteraction() {
      const wasHeld = motion.state().held;
      motion.end();
      if (wasHeld && !motion.state().held) {
        for (const { active, member } of members)
          if (active) member.endInteraction();
      }
      scheduleRender();
    },
    prepareFrame() {
      for (const { active, member } of members)
        if (active) member.prepareFrame();
    },
    stats(): StreamedSceneCoordinatorStats {
      const frame = [...members].map(({ id, active, member }) => ({
        id,
        active,
        work: member.workInputs(),
      }));
      const uploads = uploadsPending();
      return {
        motion: motion.state(),
        workPending:
          uploads ||
          frame.some(({ active, work }) => active && work.work.operations > 0),
        uploadsPending: uploads,
        members: frame,
      };
    },
    dispose() {
      for (const { member } of members) member.dispose();
      members.clear();
    },
  };
};
