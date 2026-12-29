/**
 * Helpers for composing G-code from object-model data
 */
import { MachineMode } from "@duet3d/objectmodel";

/**
 * Render an axis letter as it must appear in a G-code parameter. Lowercase axis letters have to
 * be quoted with a leading apostrophe - without it the firmware folds them to their upper-case
 * namesake (e.g. `a` would be treated as `A`).
 * @param letter Axis letter from the object model
 * @returns The letter ready to drop into a G-code, quoted when lowercase
 */
export function axisGCodeLetter(letter: string): string {
	return /[a-z]/.test(letter) ? `'${letter}` : letter;
}

/**
 * Get the parameter that keeps the laser off during a manual G1 move. With sticky laser power (M452 S1)
 * a G1 without S fires at the last used power.
 * @param machineMode Machine mode from the object model, the dashboard mode may be overridden by the user
 * @returns Parameter to append to the G1 code, empty unless the machine is in laser mode
 */
export function laserOffParameter(machineMode: MachineMode): string {
	return (machineMode === MachineMode.laser) ? " S0" : "";
}
