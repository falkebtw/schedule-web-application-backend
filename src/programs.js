'use strict';

const PROGRAMS = [
  { id: 'junior', label: 'Младшие классы' },
  { id: 'senior', label: 'Старшие классы' },
];

const PROGRAM_IDS = PROGRAMS.map((program) => program.id);
const DEFAULT_PROGRAM = 'senior';

function isProgram(value) {
  return PROGRAM_IDS.includes(value);
}

module.exports = { PROGRAMS, PROGRAM_IDS, DEFAULT_PROGRAM, isProgram };
