// d:/Eclipse/eclipse-pc/test/ytm-auto-playlist-filter.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { YtmLibraryService, isAutoPlaylistId } = require('../src/server/ytm-library-service');

function makePlaylistItem(browseId, title) {
  return {
    musicTwoRowItemRenderer: {
      title: { runs: [{ text: title }] },
      navigationEndpoint: {
        browseEndpoint: { browseId }
      }
    }
  };
}

test('isAutoPlaylistId identifies auto-generated playlists and mixes', () => {
  for (const id of ['LM', 'VLLM', 'LL', 'WL', 'VLWL', 'SE', 'FL', 'RDCLAK5uy_x', 'RDAMVM123', 'VLRDxyz', 'OLAK5uy_abc']) {
    assert.strictEqual(isAutoPlaylistId(id), true, `expected true for ${id}`);
  }
  for (const id of ['PLabc', 'VLPLabc', 'MPREb_x', '', null]) {
    assert.strictEqual(isAutoPlaylistId(id), false, `expected false for ${String(id)}`);
  }
});

test('fetchLikedPlaylists filters out auto-generated playlists and keeps user PL playlists', async () => {
  const mockAuth = {
    getRawActiveAccount: () => ({
      id: 'acc-1',
      cookie: 'SAPISID=test_sapisid; SID=test_sid',
      authUser: 0,
      pageId: null
    })
  };
  const lib = new YtmLibraryService(mockAuth, { fetchImpl: async () => ({ ok: true, status: 200, headers: new Map(), json: async () => ({}) }) });

  lib._postBrowse = async () => ({
    contents: {
      singleColumnBrowseResultsRenderer: {
        tabs: [{
          tabRenderer: {
            content: {
              sectionListRenderer: {
                contents: [{
                  gridRenderer: {
                    items: [
                      makePlaylistItem('VLPLuser123', 'My Chill Mix'),
                      makePlaylistItem('VLLM', 'Liked Music'),
                      makePlaylistItem('VLRDCLAK5uy_abc', 'My Supermix'),
                      makePlaylistItem('VLOLAK5uy_xyz', 'Album Auto')
                    ]
                  }
                }]
              }
            }
          }
        }]
      }
    }
  });

  const res = await lib.fetchLikedPlaylists();
  assert.strictEqual(res.success, true);
  assert.strictEqual(res.playlists.length, 1);
  assert.strictEqual(res.playlists[0].id, 'VLPLuser123');
  assert.strictEqual(res.playlists[0].name, 'My Chill Mix');
});
