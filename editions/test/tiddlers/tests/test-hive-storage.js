/*\
title: test-hive-storage.js
type: application/javascript
tags: [[$:/tags/test-spec]]

Tests for the Hive storage plugin.

\*/
(function(){

	/*jslint node: true, browser: true */
	/*global $tw: false */
	"use strict";

	var util = require("$:/plugins/tiddlywiki/hive-storage/util.js");

	describe("Hive storage", function() {

		describe("database names", function() {

			it("should keep the standalone wiki in the original database", function() {
				expect(util.getDatabaseName(null)).toBe("tiddlywiki");
			});

			it("should give each published wiki its own database", function() {
				var alice = util.getDatabaseName({author: "alice",permlink: "wiki-one"}),
					bob = util.getDatabaseName({author: "bob",permlink: "wiki-one"}),
					aliceTwo = util.getDatabaseName({author: "alice",permlink: "wiki-two"});
				expect(alice).not.toBe(bob);
				expect(alice).not.toBe(aliceTwo);
				expect(alice.indexOf("alice")).not.toBe(-1);
				expect(alice.indexOf("wiki-one")).not.toBe(-1);
			});

		});

		describe("root detection", function() {

			var previousRoot;

			beforeEach(function() {
				previousRoot = $tw.boot.hiveRoot;
				delete $tw.boot.hiveRoot;
			});

			afterEach(function() {
				if(previousRoot === undefined) {
					delete $tw.boot.hiveRoot;
				} else {
					$tw.boot.hiveRoot = previousRoot;
				}
			});

			it("should use the root that the shell set before the boot", function() {
				$tw.boot.hiveRoot = {author: "alice",permlink: "from-shell"};
				expect(util.getRoot({search: "",pathname: "/hive/wiki"})).toEqual({author: "alice",permlink: "from-shell"});
			});

			it("should read the root from the query string", function() {
				expect(util.getRoot({search: "?root=%40alice%2Ffrom-query",pathname: "/hive/wiki"})).toEqual({author: "alice",permlink: "from-query"});
			});

			it("should read the root from the path of the reader", function() {
				expect(util.getRoot({search: "",pathname: "/hive/wiki/@alice/from-path"})).toEqual({author: "alice",permlink: "from-path"});
				expect(util.getRoot({search: "",pathname: "/@alice/from-path/"})).toEqual({author: "alice",permlink: "from-path"});
			});

			it("should ignore a tiddler title that follows the root post", function() {
				expect(util.getRoot({search: "",pathname: "/hive/@alice/from-path/myapp-1-0"})).toEqual({author: "alice",permlink: "from-path"});
				expect(util.getRoot({search: "",pathname: "/hive/wiki/@alice/from-path/My%20App"})).toEqual({author: "alice",permlink: "from-path"});
			});

			it("should use the last root when an application opens a wiki", function() {
				expect(util.getRoot({search: "",pathname: "/hive/@alice/app/@bob/my-wiki"})).toEqual({author: "bob",permlink: "my-wiki"});
				expect(util.getRoot({search: "",pathname: "/hive/@alice/app/@bob/my-wiki/My%20Tiddler"})).toEqual({author: "bob",permlink: "my-wiki"});
			});

			it("should return null for an address that names no wiki", function() {
				expect(util.getRoot({search: "",pathname: "/hive/wiki"})).toBeNull();
			});

		});

		describe("what is restored", function() {

			it("should restore the content of the standalone wiki", function() {
				expect(util.isRestorableTitle("HelloThere",false)).toBe(true);
				expect(util.isRestorableTitle("$:/view",false)).toBe(true);
			});

			it("should restore only the settings of a published wiki", function() {
				expect(util.isRestorableTitle("HelloThere",true)).toBe(false);
				expect(util.isRestorableTitle("$:/view",true)).toBe(true);
				expect(util.isRestorableTitle("$:/theme",true)).toBe(true);
				expect(util.isRestorableTitle("$:/config/Navigation/UpdateAddressBar",true)).toBe(true);
				expect(util.isRestorableTitle("$:/state/tab",true)).toBe(true);
			});

			it("should restore the content of a wiki that exists only in this browser", function() {
				expect(util.LOCAL_WIKI_TITLE).toBe("$:/config/tiddlywiki/hive/local-wiki");
				expect(util.isRestorableTitle("HelloThere",true,true)).toBe(true);
				expect(util.isRestorableTitle("$:/view",true,true)).toBe(true);
				expect(util.isRestorableTitle("HelloThere",true,false)).toBe(false);
				expect(util.isRestorableTitle("$:/StoryList",true,true)).toBe(false);
			});

			it("should not restore state derived from the chain", function() {
				expect(util.isRestorableTitle("$:/StoryList",true)).toBe(false);
				expect(util.isRestorableTitle("$:/DefaultTiddlers",true)).toBe(false);
				expect(util.isRestorableTitle("$:/state/sidebar",true)).toBe(false);
				expect(util.isRestorableTitle("$:/hive/image-registry",true)).toBe(false);
				expect(util.isRestorableTitle("$:/config/tiddlywiki/hive/remote",true)).toBe(false);
				expect(util.isRestorableTitle("$:/config/tiddlywiki/hive/permalink",true)).toBe(false);
				expect(util.isRestorableTitle("$:/temp/HiveStorage/Log",true)).toBe(false);
			});

		});

		describe("the boot-time restore", function() {

			it("should restore local tiddlers after a reload of an unpublished wiki", function(done) {
				// This reproduces the reload of /hive/wiki/@alice/watchman
				// before its root post exists on Hive: the local marker and
				// the tiddlers created in this browser are in IndexedDB.
				var raw = $tw.wiki.getTiddlerText("$:/plugins/tiddlywiki/hive-storage/rawmarkup.js"),
					entries = {},
					finished = false,
					finish = function() {
						if(finished) { return; }
						finished = true;
						expect(restored).toContain("My Note");
						expect(restored).toContain(util.LOCAL_WIKI_TITLE);
						done();
					};
				entries[util.LOCAL_WIKI_TITLE] = JSON.stringify({title: util.LOCAL_WIKI_TITLE,text: "yes"});
				entries["My Note"] = JSON.stringify({title: "My Note",text: "Hello"});
				var db = {
					transaction: function() {
						return {
							objectStore: function() {
								return {
									openCursor: function() {
										var keys = Object.keys(entries),
											index = 0,
											request = {};
										Object.defineProperty(request,"onsuccess",{
											set: function(callback) {
												setTimeout(function() {
													if(index < keys.length) {
														var key = keys[index++];
														callback({target: {result: {key: key,value: entries[key],continue: function() {
															request.onsuccess = callback;
														}}}});
													} else {
														callback({target: {result: null}});
														// The restore finishes by writing the log tiddler
														setTimeout(finish,0);
													}
												},0);
											}
										});
										return request;
									}
								};
							}
						};
					}
				};
				var restored = [],
					fakeWindow = {
						location: {pathname: "/hive/wiki/@alice/watchman",search: ""},
						indexedDB: {
							open: function(name) {
								expect(name).toBe("tiddlywiki:hive:@alice/watchman");
								var request = {result: db};
								Object.defineProperty(request,"onsuccess",{
									set: function(callback) {
										setTimeout(function() { callback({target: request}); },0);
									}
								});
								return request;
							}
						}
					},
					fakeTw = {
						boot: {preloadDirty: []},
						hooks: {names: {}},
						utils: {stringifyList: function(list) { return list.join(" "); }},
						Tiddler: function(fields) { this.fields = fields; },
						wiki: {
							// Deliberately no getTiddlerText: the hook runs before
							// wikimethod modules are loaded.
							getTiddler: function() { return undefined; },
							tiddlerExists: function() { return false; },
							addTiddler: function(tiddler) { restored.push(tiddler.fields ? tiddler.fields.title : tiddler.title); },
							deleteTiddler: function() {}
						}
					};
				fakeWindow.$tw = fakeTw;
				new Function("$tw","window",raw)(fakeTw,fakeWindow);
				expect(fakeTw.hooks.names["th-boot-tiddlers-loaded"]).toBeDefined();
				fakeTw.hooks.names["th-boot-tiddlers-loaded"][0]();
			});

			it("should apply the same rules as the plugin modules", function() {
				// The raw markup runs before the plugin modules are available,
				// so it carries its own copy of the rules. Keep the copies in
				// sync with the helpers above.
				var raw = $tw.wiki.getTiddlerText("$:/plugins/tiddlywiki/hive-storage/rawmarkup.js");
				expect(raw).toContain("tiddlywiki:hive:@");
				expect(raw).toContain("isRestorableTitle");
				expect(raw).toContain("$:/config/tiddlywiki/hive/remote");
				expect(raw).toContain(util.LOCAL_WIKI_TITLE);
				expect(raw).toContain("saveTiddlerToIndexedDB");
				expect(raw).toContain("$:/config/HiveStorage/DefaultStoryView");
			});

		});

	});

})();
