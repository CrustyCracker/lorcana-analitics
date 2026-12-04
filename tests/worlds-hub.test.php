<?php
/**
 * Worlds hub unit checks.
 * Run: php tests/worlds-hub.test.php
 */
require_once dirname(__DIR__) . '/lib/site_config.php';
require_once dirname(__DIR__) . '/lib/worlds_hub.php';

function assert_true($cond, $msg) {
    if (!$cond) {
        fwrite(STDERR, "FAIL: $msg\n");
        exit(1);
    }
    echo "ok - $msg\n";
}

assert_true(lorcana_normalize_prize_mode('WORLDS') === 'WORLDS', 'mode WORLDS');
assert_true(lorcana_normalize_prize_mode('world_championship') === 'WORLDS', 'mode alias');
$defs = lorcana_prize_mode_defaults('WORLDS');
assert_true((int)$defs['cutSize'] === 8 && $defs['cutRule'] === 'hard', 'WORLDS cut 8 hard');

assert_true(lorcana_normalize_worlds_role('Infinity') === 'infinity', 'role infinity');
assert_true(lorcana_normalize_worlds_role('nope') === null, 'role invalid');

$hub = lorcana_normalize_worlds_hub([
    'enabled' => 1,
    'coreEventId' => '1294131',
    'infinityEventId' => '1298633', // wrong brief id still accepted if admin sets it
    'sealedEventId' => 1298647,
]);
assert_true($hub['enabled'] === true, 'hub enabled');
assert_true((int)$hub['coreEventId'] === 1294131, 'core id');
assert_true((int)$hub['infinityEventId'] === 1298633, 'infinity id passthrough');

$slots = lorcana_worlds_preset_slots([
    'enabled' => true,
    'coreEventId' => 1294131,
    'infinityEventId' => 1294133,
    'sealedEventId' => 1298647,
]);
assert_true(count($slots) === 3, 'preset 3 slots');
assert_true($slots[0]['worldsRole'] === 'core' && $slots[0]['mode'] === 'WORLDS', 'preset core');
assert_true($slots[1]['worldsRole'] === 'infinity' && (int)$slots[1]['eventId'] === 1294133, 'preset infinity corrected');
assert_true($slots[2]['worldsRole'] === 'sealed', 'preset sealed');

$slot = lorcana_normalize_tournament_slot([
    'id' => 't_w',
    'eventId' => 1294131,
    'mode' => 'WORLDS',
    'worldsRole' => 'core',
], 1294131);
assert_true($slot['mode'] === 'WORLDS', 'slot mode');
assert_true($slot['worldsRole'] === 'core', 'slot role');
assert_true((int)$slot['swissRounds'] === 11, 'slot swiss default 11');

$struct = lorcana_worlds_structure_copy();
assert_true(count($struct['days']) === 3, 'structure 3 days');

echo "ALL PASS\n";
