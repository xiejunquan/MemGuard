'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { settingsOf } = require('./policy.cjs');

async function readSettings(file) {
  try { return { values: settingsOf(JSON.parse(await fs.readFile(file, 'utf8'))), warning: null }; } catch (error) {
    return { values: settingsOf(), warning: error.code === 'ENOENT' ? null : '无法读取上次的策略，当前使用默认配置。' };
  }
}

async function writeSettings(file, values) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, `${JSON.stringify(values, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    await fs.rename(temporary, file);
  } finally {
    await fs.unlink(temporary).catch(() => {});
  }
}

module.exports = { readSettings, writeSettings };
