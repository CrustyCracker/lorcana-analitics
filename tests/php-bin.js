'use strict';

/** Szuka PHP: zmienna PHP_BIN, potem XAMPP, potem PATH. Bez PHP testy serwera są pomijane, a nie oblewane. */
const { spawnSync } = require('node:child_process');

const PHP = [process.env.PHP_BIN, 'C:\\xampp\\php\\php.exe', 'php']
    .filter(Boolean)
    .find((bin) => spawnSync(bin, ['-v']).status === 0) || null;

module.exports = {
    PHP,
    skipWithoutPhp: PHP ? false : 'brak PHP na tym komputerze (zainstaluj XAMPP albo ustaw PHP_BIN)'
};
