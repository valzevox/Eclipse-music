// d:/Eclipse/eclipse-pc/test/ytm-playlist-scope.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const {
  YtmLibraryService,
  extractTracksFromPage,
  findContinuationToken
} = require('../src/server/ytm-library-service');

function makeTrack(videoId, title = `Track ${videoId}`) {
  return {
    musicResponsiveListItemRenderer: {
      playlistItemData: { videoId },
      flexColumns: [
        { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: title }] } } },
        { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'Artist' }] } } }
      ]
    }
  };
}

function makePlaylistWithSuggestionsFixture() {
  return {
    contents: {
      twoColumnBrowseResultsRenderer: {
        secondaryContents: {
          sectionListRenderer: {
            contents: [
              {
                musicPlaylistShelfRenderer: {
                  contents: [
                    makeTrack('own_1', 'Own 1'),
                    makeTrack('own_2', 'Own 2'),
                    makeTrack('own_3', 'Own 3')
                  ]
                }
              },
              {
                musicShelfRenderer: {
                  title: { runs: [{ text: 'Suggestions' }] },
                  contents: [
                    makeTrack('sug_1', 'Suggested 1'),
                    makeTrack('sug_2', 'Suggested 2')
                  ],
                  continuations: [
                    { nextContinuationData: { continuation: 'SUGGESTION_CONT_TOKEN' } }
                  ]
                }
              },
              {
                musicCarouselShelfRenderer: {
                  contents: [
                    makeTrack('car_1', 'Carousel 1')
                  ]
                }
              }
            ]
          }
        }
      }
    }
  };
}

test('a: scoped extract returns only own playlist tracks, ignoring Suggestions and carousel', () => {
  const fixture = makePlaylistWithSuggestionsFixture();
  const tracks = extractTracksFromPage(fixture, new Set(), { scoped: true });
  assert.deepStrictEqual(tracks.map(t => t.videoId), ['own_1', 'own_2', 'own_3']);
});

test('b: continuation response with only suggestion items yields 0 tracks and null token when scoped', () => {
  const suggestionOnly = {
    continuationContents: {
      musicShelfContinuation: {
        title: { runs: [{ text: 'Recommended' }] },
        contents: [
          makeTrack('rec_1', 'Rec 1')
        ],
        continuations: [
          { nextContinuationData: { continuation: 'REC_TOKEN_2' } }
        ]
      }
    },
    onResponseReceivedActions: [
      {
        appendContinuationItemsAction: {
          targetId: 'suggestions-shelf',
          continuationItems: [
            { lockupViewModel: { contentId: 'lock_1' } }
          ]
        }
      }
    ]
  };
  const tracks = extractTracksFromPage(suggestionOnly, new Set(), { scoped: true });
  assert.strictEqual(tracks.length, 0);
  assert.strictEqual(findContinuationToken(suggestionOnly, { scoped: true }), null);
});

test('c: musicPlaylistShelfContinuation extracts its tracks and continuation token when scoped', () => {
  const shelfCont = {
    continuationContents: {
      musicPlaylistShelfContinuation: {
        contents: [
          makeTrack('cont_1', 'Cont 1'),
          makeTrack('cont_2', 'Cont 2')
        ],
        continuations: [
          { nextContinuationData: { continuation: 'NEXT_OWN_TOKEN' } }
        ]
      }
    }
  };
  const tracks = extractTracksFromPage(shelfCont, new Set(), { scoped: true });
  assert.deepStrictEqual(tracks.map(t => t.videoId), ['cont_1', 'cont_2']);
  assert.strictEqual(findContinuationToken(shelfCont, { scoped: true }), 'NEXT_OWN_TOKEN');
});

test('d: unscoped extract on the same fixture still returns all tracks (no regression for non-playlist callers)', () => {
  const fixture = makePlaylistWithSuggestionsFixture();
  const tracks = extractTracksFromPage(fixture, new Set());
  assert.deepStrictEqual(tracks.map(t => t.videoId), ['own_1', 'own_2', 'own_3', 'sug_1', 'sug_2', 'car_1']);
});

test('e: fetchTracksPaginated for VL playlist stops after page 1 when only suggestion token exists', async () => {
  const mockAuth = {
    getRawActiveAccount: () => ({
      id: 'acc-1',
      cookie: 'SAPISID=test_sapisid; SID=test_sid',
      authUser: 0,
      pageId: null
    })
  };
  const lib = new YtmLibraryService(mockAuth, { fetchImpl: async () => ({ ok: true, status: 200, headers: new Map(), json: async () => ({}) }) });

  let browseCalls = 0;
  lib._postBrowse = async () => {
    browseCalls++;
    return makePlaylistWithSuggestionsFixture();
  };

  const res = await lib.fetchTracksPaginated('VLPLuser123');
  assert.strictEqual(res.success, true);
  assert.strictEqual(browseCalls, 1);
  assert.deepStrictEqual(res.tracks.map(t => t.videoId), ['own_1', 'own_2', 'own_3']);
});
