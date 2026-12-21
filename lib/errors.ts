/** Errores del motor, con camino (path) dentro del spec para mensajes tipo Task (línea/columna las agrega el loader de YAML). */
export class SpecError extends Error {
  readonly path: string;
  constructor(message: string, path = '', located = false) {
    super(path && !located ? `${message} (en ${path})` : message);
    this.name = 'SpecError';
    this.path = path;
  }
}

export class CycleError extends Error {
  readonly chain: string[];
  constructor(chain: string[]) {
    super(`ciclo de dependencias: ${chain.join(' → ')}`);
    this.name = 'CycleError';
    this.chain = chain;
  }
}

/** Fallo de ejecución de una task (envoltura por nivel, estilo TaskRunError de go-task). */
export class TaskRunError extends Error {
  readonly task: string;
  readonly cause: unknown;
  constructor(task: string, cause: unknown) {
    super(`Failed to run task "${task}": ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'TaskRunError';
    this.task = task;
    this.cause = cause;
  }
}
