'use strict';

// The two tables from the README.
const int = { type: 'int' };
module.exports = {
  BackgroundTasks: {
    task_id: { max: 32, unique: true, mandatory: true },
    owner_name: { max: 30, mandatory: true },
    idem_key: { max: 64, unique: true, mandatory: true },
    input_hash: { max: 64, mandatory: true },
    input_text: { max: 10000, mandatory: true },
    steps_total: int,
    state: { max: 10, mandatory: true },
    created_at: int,
    finished_at: int
  },
  TaskMarks: {
    mark_key: { max: 60, unique: true, mandatory: true },
    task_id: { max: 32, mandatory: true },
    kind: { max: 10, mandatory: true },
    n: int,
    token: { max: 36, mandatory: true },
    marked_at: int,
    beat_at: int,
    ended_at: int,
    data_text: { max: 10000 }
  }
};
