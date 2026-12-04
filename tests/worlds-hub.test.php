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

$defaults = lorcana_worlds_hub_defaults();
assert_true((int)$defaults['coreEventId'] === 1294131, 'default core id');
assert_true((int)$defaults['infinityEventId'] === 1294133, 'default infinity id');
assert_true((int)$defaults['sealedEventId'] === 1298647, 'default sealed id');
$officialSlots = lorcana_worlds_preset_slots(lorcana_normalize_worlds_hub([
    'enabled' => true,
    'coreEventId' => LORCANA_WORLDS_DEFAULT_CORE,
    'infinityEventId' => LORCANA_WORLDS_DEFAULT_INFINITY,
    'sealedEventId' => LORCANA_WORLDS_DEFAULT_SEALED,
]));
assert_true(count($officialSlots) === 3 && $officialSlots[0]['id'] === 't_worlds_core', 'one-click preset slots');

$sampleDeck = [
    'id' => '7c53b783-1bf6-4d34-ac50-0e16501c6f74',
    'name' => "Schuyler D's Deck",
    'format' => 'Sealed',
    'card_count' => 50,
    'descriptor' => ['kind' => 'symbols', 'values' => ['amber', 'emerald', 'steel']],
    'descriptor_label' => [
        'label' => 'Amber, Emerald, Steel',
        'parts' => [[
            'symbols' => [
                ['symbol_key' => 'amber', 'name' => 'Amber', 'hex_code' => '#FFA500'],
                ['symbol_key' => 'emerald', 'name' => 'Emerald', 'hex_code' => '#50C878'],
                ['symbol_key' => 'steel', 'name' => 'Steel', 'hex_code' => '#71797E'],
            ],
        ]],
    ],
    'sections' => [[
        'name' => 'Main',
        'cards' => [
            [
                'quantity' => 2,
                'card' => [
                    'display_name' => 'Woody - Waiting for a Friend',
                    'attribute_values' => [
                        'Card Image' => 'https://storage.googleapis.com/spicerack_media/cards/disney-lorcana/woody.webp',
                        'Ink Cost' => 1,
                    ],
                ],
            ],
            [
                'quantity' => 1,
                'card' => [
                    'display_name' => 'Alan-a-Dale - Loyal Bard',
                    'image_url' => 'https://evil.example/nope.png',
                ],
            ],
        ],
    ]],
];
$norm = lorcana_worlds_normalize_deckbuilder_json($sampleDeck, $sampleDeck['id']);
assert_true(!empty($norm['ok']), 'normalize ok');
assert_true(count($norm['deck']['cards']) === 2, 'normalize cards');
assert_true((int)$norm['deck']['cards'][0]['qty'] === 2, 'normalize qty');
assert_true(count($norm['deck']['inks']) === 3, 'normalize 3 inks sealed');
assert_true(str_contains((string)$norm['deck']['cards'][0]['image'], 'spicerack_media'), 'card image from Card Image');
assert_true((int)$norm['deck']['cards'][0]['cost'] === 1, 'card ink cost');
assert_true($norm['deck']['cards'][1]['image'] === null, 'reject non-spicerack image');

$meta = lorcana_worlds_meta_from_inks_list([
    $norm['deck']['inks'],
    [['key' => 'amber', 'name' => 'Amber'], ['key' => 'steel', 'name' => 'Steel']],
    null,
], 3);
assert_true((int)$meta['known'] === 2, 'meta known from decks');
assert_true(!empty($meta['pairs']), 'meta pairs');

echo "ALL PASS\n";
