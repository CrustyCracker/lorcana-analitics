<?php
/**
 * Melee → PlayHub-shape normalizer unit checks.
 * Run: php tests/melee-normalize.test.php
 */
require_once dirname(__DIR__) . '/lib/melee_fetch.php';
require_once dirname(__DIR__) . '/lib/site_config.php';

function assert_true($cond, $msg) {
    if (!$cond) {
        fwrite(STDERR, "FAIL: $msg\n");
        exit(1);
    }
    echo "ok - $msg\n";
}

assert_true(melee_parse_tournament_id('496782') === 496782, 'bare id');
assert_true(melee_parse_tournament_id('https://melee.gg/Tournament/View/496782') === 496782, 'view url');
assert_true(melee_parse_tournament_id('https://www.melee.gg/Tournament/View/496782?x=1') === 496782, 'www url');
assert_true(lorcana_normalize_data_source('Melee.gg') === 'melee', 'source melee');
assert_true(lorcana_normalize_data_source('playhub') === 'playhub', 'source playhub');

// Status chip must win over prize prose ("after the tournament has ended").
$liveHtml = '<i class="fa fa-info-circle mr-1"></i>In Progress |'
    . '<p>The organizer pays prizes after the tournament has ended.</p>';
assert_true(melee_parse_display_status($liveHtml) === 'in_progress', 'live chip over ended prose');
$endedHtml = '<i class="fa fa-info-circle mr-1"></i>Ended |'
    . '<p>The organizer pays prizes after the tournament has ended.</p>';
assert_true(melee_parse_display_status($endedHtml) === 'completed', 'ended chip');

$roundHtml = '<div id="pairings-round-selector-container" class="x">'
    . '<div class="btn-group">'
    . '<button class="btn btn-gray round-selector" data-id="10" data-name="Round 1" data-is-started="True" data-is-completed="True">'
    . '<button class="btn btn-primary round-selector" data-id="11" data-name="Round 2" data-is-started="False">'
    . '</div></div>';
$parsedRounds = melee_parse_round_buttons($roundHtml, 'pairings-round-selector-container');
assert_true(count($parsedRounds) === 2, 'nested btn-group still finds rounds');
assert_true(!empty($parsedRounds[1]['current']) && !empty($parsedRounds[1]['started']), 'current btn counts as started');

// Live Swiss: Melee pre-creates Round 1..Cap; only data-is-started rounds are active.
// Regression: must NOT jump activeRound to Cap (UI showed 4/4 with max 3 pts).
$swissHtml = ''
    . '<i class="fa fa-info-circle mr-1"></i>In Progress |'
    . '<div>Rounds Cap: 4</div>'
    . '<div id="pairings-round-selector-container">'
    . '<button class="btn btn-gray round-selector" data-id="1" data-name="Round 1" data-is-started="True">'
    . '<button class="btn btn-gray round-selector" data-id="2" data-name="Round 2" data-is-started="True">'
    . '<button class="btn btn-gray round-selector" data-id="3" data-name="Round 3" data-is-started="False">'
    . '<button class="btn btn-gray round-selector" data-id="4" data-name="Round 4" data-is-started="False">'
    . '</div>'
    . '<div id="standings-round-selector-container">'
    . '<button class="btn btn-gray round-selector" data-id="1" data-name="Round 1" data-is-completed="True">'
    . '<button class="btn btn-gray round-selector" data-id="2" data-name="Round 2" data-is-completed="False">'
    . '<button class="btn btn-gray round-selector" data-id="3" data-name="Round 3" data-is-completed="False">'
    . '<button class="btn btn-gray round-selector" data-id="4" data-name="Round 4" data-is-completed="False">'
    . '</div>';
$pairR = melee_parse_round_buttons($swissHtml, 'pairings-round-selector-container');
$standR = melee_parse_round_buttons($swissHtml, 'standings-round-selector-container');
$ptr = melee_resolve_round_pointers($pairR, $standR, 4);
assert_true((int)$ptr['standingsRound'] === 1, 'standingsRound = last completed only');
assert_true((int)$ptr['activeRound'] === 2, 'activeRound = highest started pairings (not Cap 4)');
assert_true((int)$ptr['totalRounds'] === 4, 'totalRounds = Cap');
assert_true((int)$ptr['pairingsRoundId'] === 2, 'pairings id = round 2');
assert_true(($ptr['phase'] ?? '') === 'swiss', 'phase swiss during Swiss');

// Playoff buttons under Cap must NOT inflate Swiss totalRounds (Can I Tie false "2 remisy").
$playoffHtml = ''
    . '<div>Rounds Cap: 9</div>'
    . '<div id="pairings-round-selector-container">'
    . '<button class="btn btn-gray round-selector" data-id="1" data-name="Round 1" data-is-started="True">'
    . '<button class="btn btn-gray round-selector" data-id="2" data-name="Round 2" data-is-started="True">'
    . '<button class="btn btn-gray round-selector" data-id="3" data-name="Round 3" data-is-started="True">'
    . '<button class="btn btn-gray round-selector" data-id="4" data-name="Round 4" data-is-started="True">'
    . '<button class="btn btn-gray round-selector" data-id="5" data-name="Round 5" data-is-started="True">'
    . '<button class="btn btn-gray round-selector" data-id="6" data-name="Round 6" data-is-started="False">'
    . '<button class="btn btn-gray round-selector" data-id="7" data-name="Quarterfinals" data-is-started="False">'
    . '<button class="btn btn-gray round-selector" data-id="8" data-name="Semifinals" data-is-started="False">'
    . '<button class="btn btn-gray round-selector" data-id="9" data-name="Finals" data-is-started="False">'
    . '</div>'
    . '<div id="standings-round-selector-container">'
    . '<button class="btn btn-gray round-selector" data-id="1" data-name="Round 1" data-is-completed="True">'
    . '<button class="btn btn-gray round-selector" data-id="2" data-name="Round 2" data-is-completed="True">'
    . '<button class="btn btn-gray round-selector" data-id="3" data-name="Round 3" data-is-completed="True">'
    . '<button class="btn btn-gray round-selector" data-id="4" data-name="Round 4" data-is-completed="True">'
    . '<button class="btn btn-gray round-selector" data-id="5" data-name="Round 5" data-is-completed="False">'
    . '<button class="btn btn-gray round-selector" data-id="6" data-name="Round 6" data-is-completed="False">'
    . '<button class="btn btn-gray round-selector" data-id="7" data-name="Quarterfinals" data-is-completed="False">'
    . '</div>';
$pairP = melee_parse_round_buttons($playoffHtml, 'pairings-round-selector-container');
$standP = melee_parse_round_buttons($playoffHtml, 'standings-round-selector-container');
assert_true(count(array_filter($pairP, static function ($r) { return !empty($r['swiss']); })) === 6, 'six Swiss rounds parsed');
assert_true(count(array_filter($pairP, static function ($r) { return empty($r['swiss']); })) === 3, 'three playoff rounds parsed');
$ptrP = melee_resolve_round_pointers($pairP, $standP, 9);
assert_true((int)$ptrP['totalRounds'] === 6, 'totalRounds = Swiss 6 not Cap 9');
assert_true((int)$ptrP['activeRound'] === 5, 'activeRound = Swiss R5 (end of Swiss before R6)');
assert_true((int)$ptrP['standingsRound'] === 4, 'standingsRound last completed Swiss');
assert_true(($ptrP['phase'] ?? '') === 'swiss', 'still swiss phase before QF');

// Once QF started: clamp activeRound to Swiss total for Can I Tie.
$pairP[6]['started'] = true; // Quarterfinals
$ptrQ = melee_resolve_round_pointers($pairP, $standP, 9);
assert_true((int)$ptrQ['totalRounds'] === 6, 'topcut totalRounds still Swiss 6');
assert_true((int)$ptrQ['activeRound'] === 6, 'topcut activeRound clamped to Swiss 6');
assert_true(($ptrQ['phase'] ?? '') === 'topcut', 'phase topcut when QF started');
assert_true((int)$ptrQ['pairingsRoundId'] === 7, 'live pairings id = Quarterfinals');

$standing = melee_normalize_standing_row([
    'Team' => [
        'Players' => [[
            'ID' => 42,
            'Username' => 'Arkan',
            'DisplayName' => 'Arkan',
        ]],
        'ID' => 99,
    ],
    'TeamId' => 99,
    'ID' => 887,
    'Rank' => 7,
    'Points' => 6,
    'MatchWins' => 2,
    'MatchLosses' => 2,
    'MatchDraws' => 0,
    'MatchRecord' => '2-2-0',
    'OpponentMatchWinPercentage' => 0.5,
    'TeamGameWinPercentage' => 0.55,
    'OpponentGameWinPercentage' => 0.48,
    'RoundNumber' => 4,
]);
assert_true((int)$standing['match_points'] === 6, 'standing points');
assert_true((int)$standing['player']['id'] === 42, 'standing player id');
assert_true($standing['player']['best_identifier'] === 'Arkan', 'standing name');
assert_true((int)$standing['user_event_status']['matches_won'] === 2, 'ues wins');

$match = melee_normalize_match_row([
    'Guid' => 'abc',
    'TableNumber' => 2,
    'HasResult' => true,
    'ResultString' => 'Zabson won 2-1-0',
    'ByeReason' => null,
    'Competitors' => [
        [
            'Team' => ['Players' => [['ID' => 1, 'Username' => 'Zabson', 'DisplayName' => 'Zabson']]],
            'GameWins' => 2,
        ],
        [
            'Team' => ['Players' => [['ID' => 2, 'Username' => 'Czeresnia', 'DisplayName' => 'Czeresnia']]],
            'GameWins' => 1,
        ],
    ],
]);
assert_true((int)$match['winning_player'] === 1, 'winner from ResultString');
assert_true((int)$match['games_won_by_winner'] === 2, 'gw');
assert_true((int)$match['games_won_by_loser'] === 1, 'gl');
assert_true(count($match['players']) === 2, 'two players');
assert_true((int)$match['players'][0] === 1 && (int)$match['players'][1] === 2, 'players are bare ids');
assert_true((int)$match['team_1_game_wins'] === 2 && (int)$match['team_2_game_wins'] === 1, 'slot game wins');
assert_true($match['status'] === 'COMPLETE', 'complete status');
assert_true(is_array($match['player_match_relationships'][0]['player'] ?? null), 'rels keep name refs');

$draw = melee_normalize_match_row([
    'Guid' => 'd1',
    'HasResult' => true,
    'ResultString' => '0-0-3 draw',
    'Competitors' => [
        ['Team' => ['Players' => [['ID' => 3, 'Username' => 'A']]], 'GameWins' => 0],
        ['Team' => ['Players' => [['ID' => 4, 'Username' => 'B']]], 'GameWins' => 0],
    ],
]);
assert_true($draw['match_is_intentional_draw'] === true, 'draw flag');
assert_true($draw['winning_player'] === null, 'draw no winner');

$bye = melee_normalize_match_row([
    'Guid' => 'b1',
    'HasResult' => true,
    'ResultString' => 'Milqm was assigned a bye',
    'ByeReason' => 0,
    'Competitors' => [
        ['Team' => ['Players' => [['ID' => 9, 'Username' => 'Milqm']]], 'GameWins' => null],
    ],
]);
assert_true($bye['match_is_bye'] === true, 'bye from ByeReason=0');
assert_true((int)$bye['winning_player'] === 9, 'bye winner');
assert_true((int)$bye['games_won_by_winner'] === 2, 'bye default score');
assert_true((int)$bye['players'][0] === 9, 'bye player id');

// Walkower to porażka, a nie bye z wygraną.
$loss = melee_normalize_match_row([
    'Guid' => 'f1',
    'HasResult' => true,
    'ResultString' => 'Rehli forfeited the match',
    'ByeReason' => null,
    'LossReason' => 0,
    'Competitors' => [['Team' => ['Players' => [['ID' => 7, 'Username' => 'Rehli']]], 'GameWins' => null]],
]);
assert_true($loss['match_is_loss'] === true && $loss['match_is_bye'] === false, 'forfeit is a loss, not a bye');
assert_true($loss['winning_player'] === null && $loss['status'] === 'COMPLETE', 'forfeit has no winner');
$gone = melee_normalize_match_row([
    'Guid' => 'f2',
    'HasResult' => true,
    'ResultString' => 'Bye Bye forfeited the match',
    'Competitors' => [
        ['Team' => ['Players' => [['ID' => 7, 'Username' => 'Bye Bye']]], 'GameWins' => null],
        ['Team' => ['Players' => [['ID' => 8, 'Username' => 'B']]], 'GameWins' => null],
    ],
]);
assert_true((int)$gone['winning_player'] === 8 && $gone['match_is_bye'] === false, 'forfeit with two players: the other one wins');

assert_true(melee_top_cut_size($pairP) === 8, 'Quarterfinals = top 8');
assert_true(melee_top_cut_size([['name' => 'Round of 16', 'swiss' => false], ['name' => 'Quarterfinals', 'swiss' => false]]) === 16, 'Round of 16 = top 16');
assert_true(melee_top_cut_size($pairR) === null, 'no playoffs = no top cut');
assert_true((int)$ptrQ['playoffRound'] === 7, 'playoff round is numbered after Swiss');

$zero = melee_zero_standings([$match, $bye]);
assert_true(count($zero) === 3 && $zero[0]['match_points'] === 0, 'zero standings from round 1 pairings');
$dropped = melee_normalize_standing_row(['Team' => ['StatusDescription' => 'Dropped (Self)', 'Players' => [['ID' => 5, 'Username' => 'D']]]]);
assert_true($dropped['dropped'] === true && $standing['dropped'] === false, 'dropped players are marked');
assert_true(lorcana_source_for_event_id(LORCANA_MELEE_ID_BASE + 530829) === 'melee', 'id opened from a Melee link');

// Slim must keep players[] as ids even if a legacy object slipped in.
require_once dirname(__DIR__) . '/lib/playhub_slim.php';
$slimmed = lorcana_slim_match([
    'status' => 'COMPLETE',
    'games_won_by_winner' => 2,
    'games_won_by_loser' => 1,
    'winning_player' => 1,
    'players' => [
        ['id' => 1, 'best_identifier' => 'Zabson'],
        ['id' => 2, 'best_identifier' => 'Czeresnia'],
    ],
    'player_match_relationships' => [
        ['player' => ['id' => 1, 'best_identifier' => 'Zabson']],
        ['player' => ['id' => 2, 'best_identifier' => 'Czeresnia']],
    ],
]);
assert_true((int)$slimmed['players'][0] === 1 && (int)$slimmed['players'][1] === 2, 'slim coerces player objects to ids');

$slot = lorcana_normalize_tournament_slot([
    'id' => 't_melee',
    'eventId' => 0,
    'name' => 'Night City',
    'mode' => 'MAIN1',
    'source' => 'melee',
    'meleeUrl' => 'https://melee.gg/Tournament/View/496782',
    'cutSize' => 8,
    'cutRule' => 'soft',
], 1);
assert_true((int)$slot['eventId'] === 496782, 'slot parses melee url id');
assert_true($slot['source'] === 'melee', 'slot source');
assert_true($slot['mode'] === 'custom', 'MAIN1 coerced away on melee');
assert_true($slot['cutRule'] === 'hard', 'soft coerced to hard on melee');

echo "ALL PASS\n";
