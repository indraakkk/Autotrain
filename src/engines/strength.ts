/**
 * Functional strength for trail and ultra running.
 *
 * Two complementary sessions, dosed by phase:
 *   A "climb"   – single-leg strength and calf capacity for long climbs and power-hiking.
 *   B "descend" – eccentric quad control, hip/adductor stability and ankles for long descents,
 *                 the usual limiter late in mountain ultras.
 * Plus "light" (taper / down weeks) and "mobility" (post-race recovery).
 */
import type { Equipment } from "../domain/athlete.ts"
import type { Phase } from "./periodization.ts"

export type StrengthFocus = "A" | "B" | "light" | "mobility"

export interface Exercise {
  readonly name: string
  readonly prescription: string
  readonly cue: string
}

export interface StrengthSession {
  readonly focus: StrengthFocus
  readonly title: string
  readonly durationMin: number
  readonly intensity: string
  readonly exercises: ReadonlyArray<Exercise>
}

interface Dose {
  readonly sets: number
  readonly reps: string
  readonly rpe: string
  readonly durationMin: number
  readonly plyo: boolean
}

const DOSE: Readonly<Record<Exclude<Phase, "race">, Dose>> = {
  base: { sets: 3, reps: "8–10", rpe: "RPE 7 (2–3 reps in reserve)", durationMin: 45, plyo: false },
  maintenance: { sets: 3, reps: "8–10", rpe: "RPE 7 (2–3 reps in reserve)", durationMin: 40, plyo: false },
  build: { sets: 3, reps: "6–8", rpe: "RPE 8 (heavier, 2 reps in reserve)", durationMin: 40, plyo: true },
  peak: { sets: 2, reps: "6–8", rpe: "RPE 7, maintenance only", durationMin: 30, plyo: false },
  taper: { sets: 2, reps: "6–8", rpe: "RPE 6, activation only", durationMin: 20, plyo: false },
  recovery: { sets: 2, reps: "8", rpe: "RPE 5, easy", durationMin: 20, plyo: false }
}

const load = (equipment: Equipment, gym: string, dumbbells: string): string =>
  equipment === "gym" ? gym : equipment === "dumbbells" ? dumbbells : "bodyweight or a loaded backpack (water bottles)"

const sessionA = (d: Dose, eq: Equipment): ReadonlyArray<Exercise> => [
  ...(d.plyo
    ? [{ name: "Pogo hops → box jumps", prescription: "3 × 10 pogos + 3 × 5 jumps", cue: "Stiff ankles, quiet landings. First in the session, fresh." }]
    : []),
  {
    name: "Step-up (knee-height box)",
    prescription: `${d.sets} × ${d.reps} / leg, ${load(eq, "dumbbells or barbell", "dumbbells")}`,
    cue: "Drive through the whole foot of the top leg; lower slowly. Mimics steep climbing."
  },
  {
    name: "Rear-foot-elevated split squat",
    prescription: `${d.sets} × ${d.reps} / leg, ${load(eq, "barbell or dumbbells", "dumbbells")}`,
    cue: "Front knee tracks over the toes; torso slightly forward."
  },
  {
    name: "Single-leg Romanian deadlift",
    prescription: `${d.sets} × ${d.reps} / leg, ${load(eq, "kettlebell or dumbbell", "dumbbell")}`,
    cue: "Hinge at the hip, hips square, soft knee. Posterior chain + balance."
  },
  {
    name: "Calf raise, straight knee (3 s down)",
    prescription: `${d.sets} × 12–15`,
    cue: "Full range off a step. Calves carry you up every climb."
  },
  { name: "Bent-knee calf raise (soleus)", prescription: `${d.sets} × 15`, cue: "Knees bent ~30°, slow." },
  { name: "Side plank", prescription: `${d.sets} × 30–45 s / side`, cue: "Straight line ear–hip–ankle." }
]

const sessionB = (d: Dose, eq: Equipment): ReadonlyArray<Exercise> => [
  {
    name: "Eccentric step-down (3–4 s lower)",
    prescription: `${d.sets} × ${d.reps} / leg, ${load(eq, "dumbbells", "dumbbells")}`,
    cue: "Lower the free heel to the floor under control. Builds quads for long descents."
  },
  {
    name: "Lateral lunge",
    prescription: `${d.sets} × ${d.reps} / side`,
    cue: "Sit back into the hip, chest up. Frontal-plane strength for off-camber trail."
  },
  {
    name: "Single-leg hip thrust / glute bridge",
    prescription: `${d.sets} × 10 / leg${eq === "bodyweight" ? "" : ", weight on hips"}`,
    cue: "Squeeze at the top for 1 s; ribs down."
  },
  { name: "Copenhagen plank (short lever)", prescription: `${d.sets} × 20 s / side`, cue: "Knee on bench; protects the adductors and groin." },
  { name: "Tibialis raise", prescription: `${d.sets} × 15`, cue: "Back against a wall, lift the toes. Shin and ankle resilience." },
  { name: "Single-leg balance, eyes closed", prescription: `${d.sets} × 30 s / leg`, cue: "Ankle proprioception for technical terrain." },
  { name: "Dead bug", prescription: `${d.sets} × 8 / side`, cue: "Lower back stays on the floor." }
]

const sessionLight = (): ReadonlyArray<Exercise> => [
  { name: "Step-up, bodyweight", prescription: "2 × 8 / leg", cue: "Crisp and controlled, nothing heavy." },
  { name: "Eccentric step-down", prescription: "2 × 6 / leg", cue: "Slow lowering, low step." },
  { name: "Calf raise", prescription: "2 × 12", cue: "Full range." },
  { name: "Glute bridge", prescription: "2 × 10", cue: "Activation only." },
  { name: "Side plank", prescription: "2 × 20 s / side", cue: "Stop well before fatigue." }
]

const sessionMobility = (): ReadonlyArray<Exercise> => [
  { name: "Knee-to-wall ankle mobilization", prescription: "2 × 10 / side", cue: "Heel down, knee over the 2nd toe." },
  { name: "Couch stretch (hip flexors)", prescription: "2 × 45 s / side", cue: "Squeeze the glute of the back leg." },
  { name: "90/90 hip switches", prescription: "2 × 8", cue: "Slow, upright torso." },
  { name: "Thoracic rotations (open book)", prescription: "2 × 8 / side", cue: "Follow the hand with your eyes." },
  { name: "Calf and soleus stretch", prescription: "2 × 45 s each", cue: "Straight then bent knee." }
]

/** A strength session for a phase. `downWeek` lightens base/build/peak/maintenance sessions. */
export const strengthSession = (
  focus: "A" | "B",
  phase: Phase,
  downWeek: boolean,
  equipment: Equipment
): StrengthSession => {
  if (phase === "recovery") {
    return { focus: "mobility", title: "Mobility & tissue care", durationMin: 20, intensity: "Easy", exercises: sessionMobility() }
  }
  if (phase === "taper" || phase === "race" || downWeek) {
    return {
      focus: "light",
      title: "Light strength (activation)",
      durationMin: 20,
      intensity: DOSE.taper.rpe,
      exercises: sessionLight()
    }
  }
  const dose = DOSE[phase]
  return focus === "A"
    ? { focus, title: "Strength A: climb", durationMin: dose.durationMin, intensity: dose.rpe, exercises: sessionA(dose, equipment) }
    : { focus, title: "Strength B: descend & stabilize", durationMin: dose.durationMin, intensity: dose.rpe, exercises: sessionB(dose, equipment) }
}
