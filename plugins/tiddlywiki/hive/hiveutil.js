/*\
title: $:/plugins/tiddlywiki/hive/hiveutil.js
type: application/javascript
module-type: library

Helper functions for the Hive storage plugin: hashing, permlink generation,
tiddler payload serialisation and a lightweight wikitext to markdown
converter.

\*/
(function(){

	/*jslint node: true, browser: true */
	/*global $tw: false */
	"use strict";

	/*
Maximum size of a post body. Hive accepts bodies of up to 65536 bytes, we
stay comfortably below that so that we do not have to worry about the exact
accounting of multi byte characters
*/
	exports.MAX_BODY_LENGTH = 60000;

	/*
Maximum length of a post title. Hive accepts titles of up to 256 bytes
*/
	exports.MAX_TITLE_LENGTH = 200;

	/*
Maximum number of operations in a single transaction. The chain rejects a
transaction that creates more than one comment with the reply interval
assert, so comments are broadcast one per transaction and this limit only
applies to future non comment operation types
*/
	exports.MAX_OPS_PER_TRANSACTION = 1;

	/*
Maximum total size of the operations in a single transaction. The blockchain
rejects transactions whose serialized form is longer than 65536 bytes
(including the signature), so we keep the JSON form of the operations well
below that figure
*/
	/*
Maximum total size of the operations in a single transaction. The blockchain
rejects transactions whose serialized form is longer than 65536 bytes
(including the signature), so we keep the JSON form of the operations well
below that figure. Every comment operation is broadcast in its own
transaction anyway, because the chain rejects transactions that create
more than one comment
*/
	exports.MAX_TRANSACTION_LENGTH = 60000;

	/*
Minimum pause in milliseconds between two comments of the same account.
The chain enforces HIVE_MIN_REPLY_INTERVAL of 3 seconds between the
comments, and the check applies to the operations of a single transaction
as well, so a transaction may not create more than one comment. The chain
timestamps have a resolution of one second, so we wait 4 seconds to stay
clear of the limit
*/
	exports.MIN_REPLY_INTERVAL = 4000;

	/*
The name of the app in the json_metadata of a post. The identifier is
versioned with the version of the plugin, so that a reader can tell which
version of the app published a post. The fallback is used when the plugin
tiddler is not part of the wiki, for example in a unit test that builds a
store on a plain wiki
*/
	exports.APP_NAME = "tiddlywiki-hive";
	exports.PLUGIN_VERSION_FALLBACK = "1.0.0";

	/*
Return the app identifier of a post, such as tiddlywiki-hive/1.0.0. The
version is read from the info tiddler of the plugin, so that it follows the
version of the plugin without a second copy
*/
	exports.getAppIdentifier = function(wiki) {
		var tiddler = wiki && wiki.getTiddler ? wiki.getTiddler("$:/plugins/tiddlywiki/hive") : null;
		if(!tiddler && typeof $tw !== "undefined" && $tw.wiki && $tw.wiki.getTiddler) {
			tiddler = $tw.wiki.getTiddler("$:/plugins/tiddlywiki/hive");
		}
		var version = tiddler && tiddler.fields && tiddler.fields.version;
		return exports.APP_NAME + "/" + String(version || exports.PLUGIN_VERSION_FALLBACK);
	};

	/*
Return the tags of a Hive post from the configured value. Hive tags cannot
contain whitespace, so the value is split on commas and whitespace, and
empty and duplicate entries are dropped
*/
	exports.parseTagList = function(text) {
		var tags = [],
			seen = {};
		String(text === undefined || text === null ? "" : text).split(/[\s,]+/).forEach(function(tag) {
			tag = tag.trim();
			if(tag && !seen[tag]) {
				seen[tag] = true;
				tags.push(tag);
			}
		});
		return tags;
	};

	/*
Return the wire form of an operation. The extension expects operations as
["type",{...}] pairs, without the internal type property in the payload
*/
	exports.getWireOperation = function(operation) {
		var payload = {};
		Object.keys(operation).forEach(function(name) {
			if(name !== "type") {
				payload[name] = operation[name];
			}
		});
		return [operation.type,payload];
	};

	/*
Return the approximate size in characters of the wire form of an operation
*/
	exports.getOperationSize = function(operation) {
		return JSON.stringify(exports.getWireOperation(operation)).length;
	};

	/*
Return the total size in characters of the wire form of a set of operations
*/
	exports.getBatchSize = function(operations) {
		return (operations || []).reduce(function(size,operation) {
			return size + exports.getOperationSize(operation);
		},0);
	};

	/*
Tag that marks a tiddler that is a proposed change or a comment
*/
	/*
System tiddler that marks a wiki that has been started in this browser but
whose root post has not been published yet. The Indexed database keeps the
content of such a wiki, so that reopening its address continues the work
instead of overlaying it with the tiddlers of the shell
*/
	exports.LOCAL_WIKI_TITLE = "$:/config/tiddlywiki/hive/local-wiki";

	exports.COMMENT_TAG = "Proposed";

	/*
The tag of the transient tiddlers that hold the ordinary replies of the
Hive, which are not proposals. The replies are grouped by the tiddler or
the reply that they reply to, and the tag gathers all of them
*/
	exports.REPLY_TAG = "Reply";

	/*
Return the tiddler type of a reply of the Hive. The type header of the
json metadata of a post names the format of its body, and a reply that
does not name one is markdown, which is the default format of the Hive
*/
	exports.replyType = function(jsonMetadata) {
		var metadata = jsonMetadata;
		if(typeof metadata === "string") {
			try {
				metadata = JSON.parse(metadata);
			} catch(e) {
				metadata = null;
			}
		}
		var type = String((metadata && (metadata.type || metadata.format)) || "markdown").toLowerCase();
		if(type === "html" || type === "text/html") {
			return "text/html";
		}
		if(type === "text" || type === "text/plain" || type === "plain") {
			return "text/plain";
		}
		return "text/x-markdown";
	};

	/*
Fields that are not copied into the payload of a tiddler because they are
either stored explicitly or are local bookkeeping
*/
	var EXCLUDED_FIELDS = ["title","text","tags","created","modified","creator","modifier","revision","draft.of","draft.title"];

	/*
Fields of an image tiddler that configure the copies of the image and are
not published: the scale, the quality and the format of the copies, whether
a copy is stored on the chain at all and whether it is uploaded on save,
and the bookkeeping of the hosted copy. They live in the wiki only, so
that changing them does not republish an unchanged copy on the chain
*/
	var LOCAL_IMAGE_FIELDS = ["hive-image-cdn-scale","hive-image-cdn-quality","hive-image-cdn-format","hive-image-chain-scale","hive-image-chain-quality","hive-image-chain-format","hive-image-chain-external","hive-image-autoupload","hive-image-cdn-hash"];

	exports.LOCAL_IMAGE_FIELDS = LOCAL_IMAGE_FIELDS;

	/*
Return a 16 character hexadecimal hash of a string. This is not a
cryptographic hash, it is only used to detect changes and to make permlinks
unique
*/
	exports.hashString = function(text) {
		var h1 = 0x811c9dc5,
			h2 = 0x9e3779b9,
			i,
			charCode;
		text = String(text);
		for(i = 0; i < text.length; i++) {
			charCode = text.charCodeAt(i);
			h1 = Math.imul(h1 ^ charCode,16777619) >>> 0;
			h2 = Math.imul(h2 ^ charCode,2246822519) >>> 0;
			h2 = (h2 ^ (h2 >>> 13)) >>> 0;
		}
		return exports.padHex(h1) + exports.padHex(h2);
	};

	/*
Left pad a number to eight hexadecimal digits
*/
	exports.padHex = function(value) {
		var text = (value >>> 0).toString(16);
		while(text.length < 8) {
			text = "0" + text;
		}
		return text;
	};

	/*
Return a random identifier of 32 hexadecimal characters
*/
	exports.generateId = function() {
		var text = "",
			i;
		for(i = 0; i < 4; i++) {
			text += exports.padHex(Math.floor(Math.random() * 4294967296));
		}
		return text;
	};

	/*
Convert a string into something that is safe to use within a permlink.
The Hive blockchain only allows the lowercase letters, the digits and the
hyphen in permlinks (an underscore is rejected with an assert exception),
so words are separated by hyphens and every other character is replaced
by a hyphen as well. The hash suffix of the generated permlinks keeps the
results unique even when different titles collapse to the same slug
*/
	exports.slugify = function(text,maxLength) {
		var result = String(text === undefined || text === null ? "" : text);
		maxLength = maxLength || 40;
		result = result.toLowerCase();
		result = result.replace(/[^a-z0-9]+/g,"-");
		result = result.replace(/-+/g,"-");
		while(result.charAt(result.length - 1) === "-") {
			result = result.substring(0,result.length - 1);
		}
		while(result.charAt(0) === "-") {
			result = result.substring(1);
		}
		if(result.length > maxLength) {
			result = result.substring(0,maxLength);
		}
		while(result.charAt(result.length - 1) === "-") {
			result = result.substring(0,result.length - 1);
		}
		if(!result) {
			result = "tiddler";
		}
		return result;
	};

	/*
Return the permlink used for the root post of a wiki
*/
	exports.getRootPermlink = function(wikiId,wikiTitle) {
		return "tw5-" + exports.slugify(wikiTitle || "wiki") + "-" + exports.hashString(wikiId);
	};

	/*
Return the permlink used for the reply that holds a tiddler
*/
	exports.getTiddlerPermlink = function(wikiId,title) {
		return "tw5-" + exports.slugify(title) + "-" + exports.hashString(wikiId + "|" + title);
	};

	/*
Return the permlink used for one part of a tiddler that had to be split
over several replies
*/
	exports.getPartPermlink = function(permlink,part) {
		return permlink + "-p" + part;
	};

	/*
Return the permlink used for a proposal of a tiddler. The proposal is a
reply that a non owner of the wiki broadcasts to propose a change, and it
carries the hash of the proposed content, so that every proposal of a
tiddler has its own permlink
*/
	exports.getProposalPermlink = function(tiddlerPermlink,hash) {
		return tiddlerPermlink + "-prop-" + exports.hashString(hash).substring(0,16);
	};

	/*
Return the JSON representation of a value with the object keys sorted so
that the result is stable
*/
	exports.canonicalJSON = function(value) {
		var result = [],
			keys;
		if(value === null || typeof value !== "object") {
			return JSON.stringify(value);
		}
		if($tw.utils.isArray(value)) {
			for(var i = 0; i < value.length; i++) {
				result.push(exports.canonicalJSON(value[i]));
			}
			return "[" + result.join(",") + "]";
		}
		keys = Object.keys(value);
		keys.sort();
		for(var k = 0; k < keys.length; k++) {
			result.push(JSON.stringify(keys[k]) + ":" + exports.canonicalJSON(value[keys[k]]));
		}
		return "{" + result.join(",") + "}";
	};

	/*
Return the payload of a tiddler: the canonical representation that is
stored in the json_metadata of a Hive reply
*/
	exports.getTiddlerPayload = function(tiddler) {
		var fields = {},
			payload = {
				title: tiddler.fields.title,
				text: tiddler.fields.text || "",
				fields: fields,
				tags: [],
				// The dates are normalized to the 17-digit datestamps of
				// TiddlyWiki, because the created and modified fields are
				// parsed into dates when the tiddlers are read back
				created: exports.toTiddlerDate(tiddler.fields.created),
				modified: exports.toTiddlerDate(tiddler.fields.modified)
			};
		Object.keys(tiddler.fields).forEach(function(name) {
			if(EXCLUDED_FIELDS.indexOf(name) !== -1 || LOCAL_IMAGE_FIELDS.indexOf(name) !== -1) {
				return;
			}
			fields[name] = tiddler.fields[name];
		});
		if(tiddler.fields.tags) {
			payload.tags = $tw.utils.isArray(tiddler.fields.tags) ? tiddler.fields.tags.slice(0) : [tiddler.fields.tags];
		}
		return payload;
	};

	/*
Return the hash of a payload, used to detect whether a tiddler has changed
*/
	exports.getPayloadHash = function(payload) {
		return exports.hashString(exports.canonicalJSON(payload));
	};

	/*
Whether the tw5 metadata of a post identifies it as a reply that carries
the content of a tiddler. The current versions of the plugin write a type
attribute, earlier saves did not, so the presence of the tiddler payload
attributes is accepted as well. Proposals and comments always carry their
type explicitly and are not matched
*/
	exports.isTiddlerMetadata = function(tw5) {
		return Boolean(tw5 && (tw5.type === "tiddler" || (!tw5.type && tw5.title && tw5.parts)));
	};

	/*
Whether the tw5 metadata of a post identifies it as the root post of a
wiki. The current versions of the plugin write a type attribute, earlier
saves did not, so the presence of the wiki attributes is accepted as well
*/
	exports.isRootMetadata = function(tw5) {
		return Boolean(tw5 && (tw5.type === "root" || (!tw5.type && tw5.wikiid && tw5.index)));
	};

	/*
Whether a post declares that it is part of a TiddlyWiki wiki. An html
application can be a TiddlyWiki document too, so the rooted path alone must
not turn it into a wiki: the metadata has to identify a wiki root or a
tiddler. The explicit /wiki/ route is the other way to ask for the wiki
application.
*/
	exports.isWikiMetadata = function(tw5) {
		return exports.isRootMetadata(tw5) || exports.isTiddlerMetadata(tw5);
	};

	/*
Parse a reference to a Hive post. The accepted forms are the bare
permlink, @author/permlink, author/permlink and the full urls of the
frontends such as https://hive.blog/@author/permlink. Returns an object
with the permlink and, when an author is given, the author, or null when
nothing can be parsed
*/
	exports.parsePermlink = function(text) {
		text = String(text === undefined || text === null ? "" : text).trim();
		if(!text) {
			return null;
		}
		// Strip a full url, if any, keeping the last two path segments
		var match = /^https?:\/\/[^/]+\/(?:.*\/)?@?([^/@]+)\/([^/?#]+)/.exec(text);
		if(match) {
			text = match[1] + "/" + match[2];
		}
		// Strip a leading @ of the author, if any
		text = text.replace(/^@/,"");
		match = /^([^/]+)\/([^/]+)$/.exec(text);
		if(match) {
			return {author: match[1].toLowerCase(),permlink: match[2]};
		}
		// A bare permlink
		if(/^[a-z0-9-]+$/.test(text)) {
			return {author: null,permlink: text};
		}
		return null;
	};

	/*
Return a date of a tiddler as the 17-digit UTC datestamp that TiddlyWiki
uses to store the created and modified fields. The dates arrive as Date
objects, as 17-digit datestamps or as the ISO timestamps of the chain
such as 2026-11-13T02:41:21, which is utc without a timezone suffix.
A date that cannot be parsed is returned as an empty string, so that the
field module of the created and modified fields, which parses every value
into a date, does not show a wrong date
*/
	exports.toTiddlerDate = function(value) {
		if(value instanceof Date) {
			return $tw.utils.stringifyDate(value);
		}
		value = String(value === undefined || value === null ? "" : value);
		if(!value) {
			return "";
		}
		if(/^[0-9]{17}$/.test(value)) {
			return value;
		}
		// The chain timestamps are utc, without a timezone suffix
		var parsed = Date.parse(/(?:Z|[+-]\d\d:?\d\d)$/.test(value) ? value : value + "Z");
		if(isNaN(parsed)) {
			return "";
		}
		return $tw.utils.stringifyDate(new Date(parsed));
	};

	/*
Return the payload of a tiddler as a tiddler object that can be added to
the wiki
*/
	exports.payloadToTiddler = function(payload) {
		var fields = {
			title: payload.title,
			text: payload.text || ""
		};
		Object.keys(payload.fields || {}).forEach(function(name) {
			fields[name] = payload.fields[name];
		});
		if(payload.tags && payload.tags.length) {
			fields.tags = payload.tags.slice(0);
		}
		if(payload.created) {
			fields.created = payload.created;
		}
		if(payload.modified) {
			fields.modified = payload.modified;
		}
		return new $tw.Tiddler(fields);
	};

	/*
Return true when the given text is authored in markdown rather than in
TiddlyWiki wikitext. Hive originated content such as comments and
proposals is usually authored in markdown
*/
	exports.isMarkdown = function(text) {
		var lines = String(text === undefined || text === null ? "" : text).split("\n");
		for(var i = 0; i < lines.length; i++) {
			if(/^#{1,6}\s+/.test(lines[i]) || /^```/.test(lines[i])) {
				return true;
			}
		}
		return false;
	};

	/*
Convert a markdown document into TiddlyWiki wikitext. The markdown of hive
originated content such as proposals is converted into the tiddlywiki
syntax when the content is approved and stored as an official tiddler
*/
	exports.markdownToTiddlyWiki = function(markdown) {
		var lines = String(markdown === undefined || markdown === null ? "" : markdown).split("\n"),
			out = [],
			i = 0;
		while(i < lines.length) {
			var line = lines[i];
			var fenceMatch = /^```([^\n]*)$/.exec(line);
			if(fenceMatch) {
				var codeLines = [];
				i++;
				while(i < lines.length && !/^```\s*$/.test(lines[i])) {
					codeLines.push(lines[i]);
					i++;
				}
				i++;
				out.push("{{{");
				out.push(codeLines.join("\n"));
				out.push("}}}");
				continue;
			}
			var headingMatch = /^(#{1,6})\s+(.*)$/.exec(line);
			if(headingMatch) {
				out.push(new Array(headingMatch[1].length + 1).join("!") + " " + headingMatch[2]);
				i++;
				continue;
			}
			var linkMatch = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(line);
			if(linkMatch) {
				out.push("[[" + linkMatch[2] + "|" + linkMatch[1] + "]]");
				i++;
				continue;
			}
			var boldMatch = /^\*\*(.+)\*\*$/.exec(line);
			if(boldMatch) {
				out.push("''" + boldMatch[1] + "''");
				i++;
				continue;
			}
			var italicMatch = /^_(.+)_$/.exec(line);
			if(italicMatch) {
				out.push("//" + italicMatch[1] + "//");
				i++;
				continue;
			}
			out.push(line);
			i++;
		}
		return out.join("\n");
	};

	/*
Convert a wikitext tiddler into markdown. The optional linkResolver
callback is passed the target of a link and should return the URL to use
or null to leave the link alone
*/
	exports.wikitextToMarkdown = function(text,linkResolver,imageResolver) {
		var lines = String(text === undefined || text === null ? "" : text).split("\n"),
			output = [],
			index = 0,
			codeLines = null,
			codeLang = "";
		while(index < lines.length) {
			var line = lines[index];
			// Code blocks
			var codeMatch = /^<<<\s*([^\s]*)\s*$/.exec(line);
			if(codeMatch) {
				codeLang = codeMatch[1] || "";
				codeLines = [];
				index++;
				while(index < lines.length && !/^<<<\s*$/.test(lines[index])) {
					codeLines.push(lines[index]);
					index++;
				}
				index++;
				output.push("```" + codeLang);
				output.push(codeLines.join("\n"));
				output.push("```");
				continue;
			}
			// Headings
			var headingMatch = /^(!{1,6})\s*(.*)$/.exec(line);
			if(headingMatch) {
				output.push(new Array(headingMatch[1].length + 1).join("#") + " " + exports.inlineToMarkdown(headingMatch[2],linkResolver,imageResolver));
				index++;
				continue;
			}
			// Horizontal rules
			if(/^\s*---\s*$/.test(line)) {
				output.push("---");
				index++;
				continue;
			}
			// Block quotes
			var quoteMatch = /^"""\s*(.*)$/.exec(line);
			if(quoteMatch) {
				output.push("> " + exports.inlineToMarkdown(quoteMatch[1],linkResolver,imageResolver));
				index++;
				continue;
			}
			// Lists
			var listMatch = /^(\s*)([*#]+)\s*(.*)$/.exec(line);
			if(listMatch) {
				var level = listMatch[2].length,
					marker = listMatch[2].charAt(0) === "#" ? "1." : "-",
					indent = "";
				for(var l = 1; l < level; l++) {
					indent += "  ";
				}
				output.push(indent + marker + " " + exports.inlineToMarkdown(listMatch[3],linkResolver,imageResolver));
				index++;
				continue;
			}
			// Everything else
			output.push(exports.inlineToMarkdown(line,linkResolver,imageResolver));
			index++;
		}
		return output.join("\n");
	};

	/*
Convert the inline markup of a single line of wikitext into markdown
*/
	exports.inlineToMarkdown = function(text,linkResolver,imageResolver) {
		var result = String(text === undefined || text === null ? "" : text),
			placeholders = [];
		/*
	Code and links are stashed away, so that the replacements of the
	emphasis markup cannot mess them up
	*/
		function stash(value) {
			placeholders.push(value);
			return "\u0000" + (placeholders.length - 1) + "\u0000";
		}
		// Inline code (triple braces in TW5) - don't convert to markdown code in a way that breaks things
		result = result.replace(/\{\{\{([\s\S]*?)\}\}\}/g,function(match,content) {
			return stash("`" + exports.plainText(content) + "`");
		});
		// Images - [img[imagetiddler]] and [img[alt|imagetiddler]]. An
		// image that the image resolver resolves to a url is published as
		// a markdown image, so that the post shows the image
		result = result.replace(/\[img(?:\[[^\[\]]*\])?\[([^\]]*)\]\]/g,function(match,content) {
			var alt = "",
				target = content,
				separator = content.indexOf("|");
			if(separator !== -1) {
				alt = content.substring(0,separator);
				target = content.substring(separator + 1);
			}
			var url = imageResolver ? imageResolver(target) : null;
			if(url) {
				return stash("![" + exports.plainText(alt) + "](" + url + ")");
			}
			if(/^(?:https?:)?\/\//.test(target)) {
				return stash("![" + exports.plainText(alt) + "](" + target.replace(/\s+/g,"%20") + ")");
			}
			return stash(exports.plainText(alt) || target);
		});
		// Transcluded image tiddlers - {{imagetiddler}}
		result = result.replace(/\{\{([^{}\s][^{}]*)\}\}/g,function(match,target) {
			var url = imageResolver ? imageResolver(target) : null;
			if(url) {
				return stash("![" + exports.plainText(target) + "](" + url + ")");
			}
			return stash(match);
		});
		// Links - [[label|target]] and [[target]]. A target that a link
		// resolver cannot resolve is only kept as a link when it is a
		// url on its own, otherwise the link would point out of the wiki
		// and dead ends are shown as plain text
		result = result.replace(/\[\[([^\]\|]*)\|([^\]]*)\]\]/g,function(match,label,target) {
			var url = linkResolver ? linkResolver(target) : null;
			if(url) {
				return stash("[" + exports.plainText(label) + "](" + url + ")");
			}
			if(/^(?:https?:)?\/\//.test(target) || /^\//.test(target)) {
				return stash("[" + exports.plainText(label) + "](" + target.replace(/\s+/g,"%20") + ")");
			}
			return stash(exports.plainText(label));
		});
		result = result.replace(/\[\[([^\]]*)\]\]/g,function(match,target) {
			var url = linkResolver ? linkResolver(target) : null;
			if(url) {
				return stash("[" + exports.plainText(target) + "](" + url + ")");
			}
			if(/^(?:https?:)?\/\//.test(target) || /^\//.test(target)) {
				return stash("[" + exports.plainText(target) + "](" + target.replace(/\s+/g,"%20") + ")");
			}
			return stash(exports.plainText(target));
		});
		// Bold and italic
		result = result.replace(/''(.*?)''/g,"**$1**");
		result = result.replace(/\/\/(.*?)\/\//g,"*$1*");
		result = result.replace(/__(.*?)__/g,"<u>$1</u>");
		// Strip remaining wiki markup that has no markdown equivalent
		result = result.replace(/\{\{([^{}]*)\}\}/g,"{{$1}}");
		// Put the code and the links back
		result = result.replace(/\u0000(\d+)\u0000/g,function(match,index) {
			return placeholders[index];
		});
		return result;
	};

	/*
Remove the most common wiki markup from a piece of text so that it can be
used as the label of a markdown link
*/
	exports.plainText = function(text) {
		return String(text === undefined || text === null ? "" : text)
			.replace(/''/g,"")
			.replace(/\/\//g,"")
			.replace(/__/g,"")
			.replace(/\{\{([^{}]*)\}\}/g,"$1");
	};

	/*
Convert hivelink procedure calls into markdown links to the Hive
front-end. The space call syntax is

	<<hivelink accountId permlink "Caption">>

and is published as `[Caption](https://hive.blog/accountId/permlink)`
so that the blog post shows a normal link to the Hive post
*/
	exports.expandHiveLinks = function(text,frontEnd) {
		frontEnd = frontEnd || "https://hive.blog";
		var including = function(account,permlink) {
			account = String(account || "").replace(/^@/,"");
			permlink = String(permlink || "").replace(/^@/,"");
			return "(Including contents of [" + account + "/" + permlink + "](" + frontEnd + "/" + account + "/" + permlink + "))";
		};
		var includeRe = /<<hivetransclude\s+@?([^\s>"'=]+)\s+@?([^\s>"'=]+)[\s\S]*?>>/g,
			result = String(text === undefined || text === null ? "" : text).replace(includeRe,function(match,account,permlink) {
				return including(account,permlink);
			}),
			re = /<<hivelink\s+([\s\S]*?)>>/g;
		return result.replace(re,function(match,body) {
			var parsed = exports.parseHiveLinkCall(body);
			if(parsed && parsed.transclude) {
				return including(parsed.author,parsed.permlink);
			}
			var linkRe = /^\s*@?([^\s>"'=]+)\s+@?([^\s>"'=]+)\s*(?:(?:"([^"]*)"|'([^']*)'|\[\[([^\]]*)\]\]))?[\s\S]*$/,
				parts = linkRe.exec(body);
			if(!parts) {
				return match;
			}
			var caption = parts[3] || parts[4] || parts[5] || parts[2];
			return "[" + caption + "](" + frontEnd + "/" + parts[1].replace(/^@/,"") + "/" + parts[2].replace(/^@/,"") + ")";
		});
	};

	/*
Return the body of a post for a tiddler. The body is a human readable
markdown rendering of the tiddler, the canonical text is kept in the
json_metadata of the post
*/
	exports.makeTiddlerBody = function(payload,options) {
		options = options || {};
		var lines = [],
			markdown = "",
			bodyFree = false;
		if(options.tiddler) {
			// Binary tiddlers such as images keep their data in the metadata of
			// the post, the body of the post stays free of the encoded data.
			// The registry of the hosted copies of the images is a JSON tiddler
			// that is only read by the plugin: like the data of an image, its
			// text is kept in the metadata of the post
			var declaredType = String(options.tiddler.fields.type || "text/vnd.tiddlywiki").toLowerCase().split(";")[0].trim(),
				contentTypeInfo = $tw.config.contentTypeInfo[declaredType];
			// Binary tiddlers keep their data in the metadata. Html tiddlers
			// also stay out of the body: html does not translate to markdown,
			// and pasting a document into a body would duplicate it in the
			// body and in the metadata, chunking both. They get the same short
			// "best read in a TiddlyWiki5 reader" note as image tiddlers.
			bodyFree = !!(contentTypeInfo && contentTypeInfo.encoding === "base64") ||
				declaredType === "text/html" || declaredType === "application/xhtml+xml" ||
				options.tiddler.fields.title === exports.IMAGE_REGISTRY_TITLE;
		}
		if(!bodyFree) {
			// TiddlyWiki originated content is converted into markdown, hive
			// originated content such as comments and proposals is usually
			// authored in markdown already
			markdown = exports.isMarkdown(payload.text) ? String(payload.text || "") : exports.wikitextToMarkdown(payload.text,options.linkResolver,options.imageResolver);
		}
		// The body of an image stays free of the hosted image: the url of
		// the hosted copy is kept with the metadata of the post, and the
		// readers of the wiki load the image from there. A body that does
		// not depend on the hosted copy also does not change when the
		// image is uploaded or its hosted settings change, so that the
		// copy on the chain is not broadcast again for it
		markdown = exports.expandHiveLinks(markdown,options.frontEnd);
		lines.push("> **Note:** This post is part of a wiki published from [TiddlyWiki5](https://tiddlywiki.com).");
		lines.push("> The canonical text of the tiddler is stored in the `tw5` metadata of this post, and the");
		if(options.canonicalUrl) {
			lines.push("> tiddler is best read in a [TiddlyWiki5 reader](" + options.canonicalUrl + ").");
		} else {
			lines.push("> tiddler is best read in a TiddlyWiki5 reader.");
		}
		lines.push("");
		lines.push("# " + payload.title);
		lines.push("");
		if(markdown) {
			lines.push(markdown);
		}
		var body = lines.join("\n");
		if(body.length > exports.MAX_BODY_LENGTH) {
			body = body.substring(0,exports.MAX_BODY_LENGTH) + "\n\n> *(the body of this post was truncated, the complete text is in the metadata)*";
		}
		return body;
	};

	/*
Return the body of a proposal reply. The proposal is a reply that a non
owner of a wiki broadcasts to propose a change to a tiddler, the proposed
content is kept in the json_metadata of the reply
*/
	exports.makeProposalBody = function(title,options) {
		options = options || {};
		var lines = [];
		lines.push("> **Note:** This reply proposes a change to the tiddler **" + title + "** of a wiki published from [TiddlyWiki5](https://tiddlywiki.com).");
		lines.push("> The proposed content is stored in the `tw5` metadata of this reply. Only the owner of the wiki");
		if(options.canonicalUrl) {
			lines.push("> can publish it; this wiki can be read in a [TiddlyWiki5 reader](" + options.canonicalUrl + ").");
		} else {
			lines.push("> can publish it; this wiki can be read in a TiddlyWiki5 reader.");
		}
		return lines.join("\n");
	};

	/*
Return the body of the root post of a wiki, an index of the tiddlers.
The root post is the entry point for a Hive wiki presence: the app
(standalone HTML) can load this post and follow its replies.
*/
	exports.makeRootBody = function(root,options) {
		options = options || {};
		var lines = [],
			appUrl = options.appUrl || "";
		lines.push("> **Note:** This post is the root of a wiki published from [TiddlyWiki5](https://tiddlywiki.com).");
		lines.push("> Each tiddler of the wiki is stored as a reply to this post.");
		if(options.canonicalUrl) {
			lines.push("> Read this wiki in a [TiddlyWiki5 reader](" + options.canonicalUrl + ").");
		}
		if(appUrl) {
			lines.push("> Open the app: [" + appUrl + "](" + appUrl + ")");
		}
		lines.push("");
		lines.push("# " + root.wikititle);
		lines.push("");
		if(root.description) {
			lines.push(exports.expandHiveLinks(root.description,options.frontEnd));
			lines.push("");
		}
		lines.push("## Contents");
		lines.push("");
		root.index.forEach(function(entry) {
			lines.push("- [" + exports.plainText(entry.title) + "](" + entry.url + ")");
		});
		return lines.join("\n");
	};

	/*
Return the tiddler title of a post, truncated to the maximum length
*/
	exports.makeTitle = function(title) {
		title = String(title === undefined || title === null ? "" : title);
		if(title.length <= exports.MAX_TITLE_LENGTH) {
			return title;
		}
		return title.substring(0,exports.MAX_TITLE_LENGTH - 11) + "..." + exports.hashString(title).substring(0,8);
	};

	/*
Image handling. An image of the wiki is published twice: the chain carries
a copy as base64 in the metadata of the replies of the wiki, and the image
hoster of the Hive carries a copy that the markdown bodies of the posts
reference, so that the images are visible on the front-ends of the Hive.
Both copies can be scaled down and re-encoded, because a full size image
costs several replies on the chain and is slow to load from the hoster.
The settings of the two copies are fields of the tiddler, the copy that is
stored on the chain is the copy that a reader of the wiki receives
*/
	exports.IMAGE_URL_FIELD = "hive-image-url";
	exports.IMAGE_CDN_HASH_FIELD = "hive-image-cdn-hash";
	exports.IMAGE_SRC_HASH_FIELD = "hive-image-src-hash";
	exports.IMAGE_CHAIN_HASH_FIELD = "hive-image-chain-hash";
	exports.IMAGEHOSTER_CHALLENGE = "ImageSigningChallenge";
	exports.IMAGE_SETTINGS_FIELDS = {
		"cdn-scale": "1",
		"cdn-quality": "0.8",
		"cdn-format": "webp",
		"chain-scale": "1",
		"chain-quality": "1",
		"chain-format": "webp",
		"chain-external": "",
		"autoupload": ""
	};

	/*
	The body of a reply that marks the copy of a removed tiddler. The
	chain rejects a comment with an empty body, so the body names the
	removal; the wiki recognizes the removal by the metadata of the reply.
	The body is kept as it was written by the earlier versions of the app,
	so that the tombstones of a wiki are all alike
	*/
	exports.TOMBSTONE_BODY = "> **Note:** This tiddler has been removed from the wiki that this post belongs to.";

	/*
	The title of the tiddler that holds the registry of the hosted copies of
	the images. The registry is a JSON tiddler whose text is a dictionary
	that is keyed by the title of an image tiddler, and whose entries hold
	the url and the hash of the hosted copy of the image and a snapshot of
	the fields of the tiddler that configure it. The registry is published
	with the wiki, so that a wiki that is loaded on another device restores
	the urls and the settings of the images, which the copies of the images
	on the chain do not carry
	*/
	exports.IMAGE_REGISTRY_TITLE = "$:/hive/image-registry";

	/*
	The fields of an image tiddler that a snapshot in the registry of the
	hosted copies holds: the settings of the image. The hash of the hosted
	copy is not part of the snapshot, it is the hash of the entry, and the
	url of the hosted copy is the url of the entry
	*/
	exports.IMAGE_REGISTRY_SNAPSHOT_FIELDS = LOCAL_IMAGE_FIELDS.filter(function(name) {
		return name !== "hive-image-cdn-hash";
	});

	/*
	Return the entries of the registry of the hosted copies from its text,
	a dictionary that is keyed by the title of an image tiddler. An invalid
	text yields an empty dictionary, an entry that is not sane is dropped:
	an entry holds the url and the hash of the hosted copy as strings and
	the snapshot of the settings as a dictionary of strings
	*/
	exports.getImageRegistryEntries = function(text) {
		var entries = {},
			json;
		try {
			json = JSON.parse(String(text || "") || "{}");
		} catch(err) {
			return entries;
		}
		if(!json || typeof json !== "object" || $tw.utils.isArray(json)) {
			return entries;
		}
		Object.keys(json).forEach(function(title) {
			var value = json[title],
				entry = {};
			if(!value || typeof value !== "object" || $tw.utils.isArray(value)) {
				return;
			}
			if(typeof value.url === "string" && value.url) {
				entry.url = value.url;
			}
			if(typeof value.hash === "string" && value.hash) {
				entry.hash = value.hash;
			}
			if(value.fields && typeof value.fields === "object" && !$tw.utils.isArray(value.fields)) {
				var fields = {};
				Object.keys(value.fields).forEach(function(name) {
					if(typeof value.fields[name] === "string") {
						fields[name] = value.fields[name];
					}
				});
				if(Object.keys(fields).length) {
					entry.fields = fields;
				}
			}
			if(Object.keys(entry).length) {
				entries[title] = entry;
			}
		});
		return entries;
	};

	/*
	Return the text of the registry of the hosted copies for the given
	entries, stable so that an unchanged registry is not published again
	*/
	exports.makeImageRegistryText = function(entries) {
		return exports.canonicalJSON(entries || {});
	};

	/*
	Return the entry of an image tiddler for the registry of the hosted
	copies: the url and the hash of the hosted copy, which the fields of
	the tiddler hold, and a snapshot of the settings of the image. The
	values of an entry that exists already are kept when the tiddler does
	not carry them, so that an entry that was loaded from the registry
	survives the sync. An entry without content yields null
	*/
	exports.makeImageRegistryEntry = function(tiddler,existing) {
		var entry = {},
			url = tiddler.fields[exports.IMAGE_URL_FIELD] || (existing && existing.url),
			hash = tiddler.fields[exports.IMAGE_CDN_HASH_FIELD] || (existing && existing.hash);
		if(url) {
			entry.url = String(url);
		}
		if(hash) {
			entry.hash = String(hash);
			if(!entry.url && existing && existing.url) {
				entry.url = existing.url;
			}
		}
		var fields = {};
		exports.IMAGE_REGISTRY_SNAPSHOT_FIELDS.forEach(function(name) {
			if(tiddler.fields[name] !== undefined) {
				fields[name] = String(tiddler.fields[name]);
			}
		});
		if(Object.keys(fields).length) {
			entry.fields = fields;
		}
		return Object.keys(entry).length ? entry : null;
	};

	/*
	Return the fields that an image tiddler is missing and that an entry of
	the registry of the hosted copies holds: the url and the hash of the
	hosted copy and the settings of the image. Fields that the tiddler
	carries are never changed, so that the settings of the wiki of the user
	are not overwritten by the registry. Fields that are not missing yield
	null
	*/
	exports.getImageRegistryHydration = function(entry,tiddler) {
		var fields = {};
		if(entry.url && tiddler.fields[exports.IMAGE_URL_FIELD] === undefined) {
			fields[exports.IMAGE_URL_FIELD] = entry.url;
		}
		if(entry.hash && tiddler.fields[exports.IMAGE_CDN_HASH_FIELD] === undefined) {
			fields[exports.IMAGE_CDN_HASH_FIELD] = entry.hash;
		}
		Object.keys(entry.fields || {}).forEach(function(name) {
			if(tiddler.fields[name] === undefined) {
				fields[name] = entry.fields[name];
			}
		});
		return Object.keys(fields).length ? fields : null;
	};

	/*
Whether the copy described by the settings needs a transform at all: a
scale below 100%, a re-encode, or a conversion to webp of an image that
is not webp already and not an animated gif, which the canvas would
strip down to its first frame
*/
	exports.imageNeedsTransform = function(tiddler,settings) {
		if(settings.scale > 0 && settings.scale < 1 || settings.quality < 1) {
			return true;
		}
		if(settings.format === "keep") {
			return false;
		}
		var type = tiddler ? tiddler.fields.type : "";
		return type !== "image/webp" && type !== "image/gif";
	};

	/*
Return the image settings of a tiddler. The fields of the tiddler override
the defaults that are given as config tiddlers, which in turn fall back to
the built in defaults
*/
	exports.getImageSettings = function(tiddler,defaults) {
		var fields = tiddler ? tiddler.fields : {},
			settings = {cdn: {},chain: {},external: false,autoupload: false};
		defaults = defaults || {};
		function number(name,builtin) {
			var raw = fields[name] !== undefined ? fields[name] : defaults[name],
				parsed = parseFloat(raw);
			if(!isNaN(parsed) && parsed >= 0 && parsed <= 1) {
				return parsed;
			}
			return builtin;
		}
		function text(name,builtin) {
			var raw = fields[name] !== undefined ? fields[name] : defaults[name];
			raw = String(raw === undefined || raw === null ? "" : raw).trim().toLowerCase();
			return raw === "keep" ? "keep" : builtin;
		}
		// The scale and quality of the copy that is hosted on the image
		// hoster of the Hive
		settings.cdn.scale = number("hive-image-cdn-scale",1);
		settings.cdn.quality = number("hive-image-cdn-quality",0.8);
		settings.cdn.format = text("hive-image-cdn-format","webp");
		// The scale and quality of the copy that is stored on the chain
		settings.chain.scale = number("hive-image-chain-scale",1);
		settings.chain.quality = number("hive-image-chain-quality",1);
		settings.chain.format = text("hive-image-chain-format","webp");
		// When no copy of the image is stored on the chain at all, the
		// readers of the wiki load it from the image hoster
		var external = fields["hive-image-chain-external"] !== undefined ? fields["hive-image-chain-external"] : defaults["hive-image-chain-external"];
		settings.external = external === "yes" || external === true;
		var autoupload = fields["hive-image-autoupload"] !== undefined ? fields["hive-image-autoupload"] : defaults["hive-image-autoupload"];
		settings.autoupload = autoupload === "yes" || autoupload === true;
		return settings;
	};

	/*
Whether a tiddler holds binary content such as an image
*/
	exports.isImageTiddler = function(tiddler) {
		if(!tiddler) {
			return false;
		}
		var contentTypeInfo = $tw.config.contentTypeInfo[tiddler.fields.type || "text/vnd.tiddlywiki"];
		return Boolean(contentTypeInfo && contentTypeInfo.encoding === "base64");
	};

	/*
Decode a base64 text into bytes and encode bytes into a base64 text
*/
	exports.decodeBase64 = function(text) {
		var binary = atob(String(text === undefined || text === null ? "" : text).replace(/\s+/g,"")),
			bytes = new Uint8Array(binary.length);
		for(var i = 0; i < binary.length; i++) {
			bytes[i] = binary.charCodeAt(i);
		}
		return bytes;
	};

	exports.encodeBase64 = function(bytes) {
		var chunk = 0x8000,
			parts = [];
		for(var i = 0; i < bytes.length; i += chunk) {
			parts.push(String.fromCharCode.apply(null,bytes.subarray(i,i + chunk)));
		}
		return btoa(parts.join(""));
	};

	/*
Serialize bytes as the JSON of a node buffer. The Hive Keychain signs
such a message as the bytes themselves, which the image hoster of the
Hive requires: the signature of an upload covers the sha256 of the
challenge and the bytes of the image
*/
	exports.bufferJsonMessage = function(bytes) {
		var data = new Array(bytes.length);
		for(var i = 0; i < bytes.length; i++) {
			data[i] = bytes[i];
		}
		return JSON.stringify({type: "Buffer",data: data});
	};

	/*
Return the sha256 hash of the challenge and the bytes of an image, the
value that the signature of an image upload covers. The hash is computed
with the web crypto api, which is available in the secure contexts that
the wiki runs in
*/
	exports.imageChallengeHash = function(bytes,callback) {
		var prefix = new TextEncoder().encode(exports.IMAGEHOSTER_CHALLENGE),
			data = new Uint8Array(prefix.length + bytes.length);
		data.set(prefix);
		data.set(bytes,prefix.length);
		var subtle = (window.crypto || {}).subtle;
		if(!subtle) {
			return callback("The web crypto api is not available in this context, images cannot be signed for the upload");
		}
		subtle.digest("SHA-256",data).then(function(digest) {
			var view = new Uint8Array(digest),
				hex = "";
			for(var i = 0; i < view.length; i++) {
				hex += (view[i] < 16 ? "0" : "") + view[i].toString(16);
			}
			callback(null,hex);
		},function(err) {
			callback("Cannot hash the image for the upload: " + err.message);
		});
	};

	/*
Scale an image down and re-encode it. The text is the base64 data of the
tiddler, the type its content type, and the options carry the scale (a
fraction of the original width and height), the quality (0..1) of the
re-encoding and the format of the copy: "webp" (the default) re-encodes
every image as webp, which is the best compression for the quality that
the browsers of the readers support, and "keep" re-encodes in the format
of the image itself. The callback is invoked with (err,result) where the
result holds the base64 text and the content type of the copy, the size
of the image and of its data, and a flag that tells whether the data
changed at all. A copy that would be larger than the image itself is not
published: the image is kept as it is instead. An image that is neither
scaled nor re-encoded is returned unchanged, and an animated image is
not re-encoded either, because the canvas would lose all but the first
frame
*/
	exports.transformImage = function(text,type,options,callback) {
		options = options || {};
		var scale = options.scale !== undefined ? options.scale : 1,
			quality = options.quality !== undefined ? options.quality : 1,
			// The format of the copy: webp unless the settings of the
			// copy keep the format of the image
			format = options.format === "keep" ? null : (options.format === "image/png" ? "image/png" : "image/webp");
		text = String(text === undefined || text === null ? "" : text);
		if((scale >= 1 || scale <= 0) && quality >= 1 && (!format || format === type)) {
		// Nothing to scale, re-encode or convert
			return callback(null,{text: text,type: type,changed: false});
		}
		var bytes;
		try {
			bytes = exports.decodeBase64(text);
		} catch(e) {
			return callback("Cannot decode the image data: " + e.message);
		}
		var blob = new Blob([bytes],{type: type});
		createImageBitmap(blob).then(function(source) {
			// Animated images lose all but the first frame on the
			// canvas, so they are kept as they are
			if(type === "image/gif") {
				return callback(null,{text: text,type: type,changed: false,width: source.width,height: source.height});
			}
			try {
				var width = Math.max(1,Math.round(source.width * scale)),
					height = Math.max(1,Math.round(source.height * scale)),
					canvas = document.createElement("canvas");
				canvas.width = width;
				canvas.height = height;
				var context = canvas.getContext("2d");
				context.drawImage(source,0,0,width,height);
				source.close();
				canvas.toBlob(function(scaled) {
					if(!scaled) {
						return callback("Cannot re-encode the image");
					}
					scaled.arrayBuffer().then(function(buffer) {
						var scaledBytes = new Uint8Array(buffer),
							scaledType = scaled.type || type;
						// A browser that cannot encode the requested
						// format falls back to png silently; the copy is
						// only published when it is not larger than the
						// image itself, so that a browser without a webp
						// encoder keeps the image as it is instead of
						// blowing it up as png
						if(scaledBytes.length >= bytes.length && (scale >= 1 || scale <= 0)) {
							return callback(null,{text: text,type: type,changed: false,width: source.width,height: source.height});
						}
						callback(null,{
							text: exports.encodeBase64(scaledBytes),
							type: scaledType,
							changed: true,
							width: width,
							height: height,
							bytes: scaledBytes.length
						});
					},function(err) {
						callback("Cannot read the re-encoded image: " + err.message);
					});
				},format || type,quality);
			} catch(e) {
				callback("Cannot scale the image: " + e.message);
			}
		},function(err) {
			callback("Cannot read the image of the tiddler: " + (err.message || err));
		});
	};

	/*
Return the title named by the uri fragment of the reader address. A
TiddlyWiki fragment may carry the anchor after a colon, and the title is
percent-encoded in the address.
*/
	exports.getFragmentTitle = function(hash) {
		var value = String(hash === undefined || hash === null ? "" : hash);
		if(value.charAt(0) === "#") {
			value = value.substring(1);
		}
		if(!value) {
			return "";
		}
		var colon = value.indexOf(":");
		if(colon !== -1) {
			value = value.substring(0,colon);
		}
		try {
			value = decodeURIComponent(value);
		} catch(e) {}
		return value.trim();
	};

	/*
Return the title named by the path of a rooted reader address, for
example /hive/@author/permlink/My%20Tiddler. The path after the root post
is the tiddler title, so that a tiddler can be named without a uri
fragment or a query parameter. Returns an empty string when the path
names only the root post.
*/
	exports.getPathTitle = function(pathname) {
		var path = String(pathname === undefined || pathname === null ? "" : pathname).replace(/\/+$/,""),
			match = /\/@[^/]+\/[^/?#]+\/(.+)$/.exec(path);
		if(!match) {
			return "";
		}
		var value = match[1];
		try {
			value = decodeURIComponent(value);
		} catch(e) {}
		return value.trim();
	};

	/*
Return the key of a Hive post in the map of fetched post bodies. The
author is case insensitive on the chain, so it is normalized here as well
*/
	exports.getHivePostKey = function(author,permlink) {
		return String(author || "").replace(/^@/,"").toLowerCase() + "/" + String(permlink || "").replace(/^@/,"");
	};

	/*
Parse a call of the hivelink procedure and decide whether it asks for
the body of the post to be transcluded instead of rendered as a link.
Returns {author,permlink,transclude} or null when the call does not name
a post. The transclusion mode is named by the word "transclude", "inline"
or "body" as a bare argument or as a named argument, for example

	<<hivelink accountId permlink "Label" transclude:"yes">>
	<<hivelink accountId permlink transclude>>
	<<hivetransclude accountId permlink>>
*/
	exports.parseHiveLinkCall = function(text) {
		var body = String(text === undefined || text === null ? "" : text).trim(),
			tokens = body.match(/(?:"[^"]*"|'[^']*'|\[\[[^\]]*\]\]|\S+)/g) || [];
		if(tokens.length < 2) {
			return null;
		}
		var author = tokens[0].replace(/^"|"$/g,"").replace(/^@/,""),
			permlink = tokens[1].replace(/^"|"$/g,"").replace(/^@/,""),
			transclude = /(?:^|\s)(?:mode\s*[:=]\s*)?["']?(?:transclude|inline|body)["']?(?=\s|$)/i.test(body) ||
				/(?:^|\s)transclude\s*[:=]\s*["']?(?:yes|true|inline|body)["']?(?=\s|$)/i.test(body) ||
				Boolean(tokens[4] && /^["']?(?:yes|true|inline|body)["']?$/i.test(tokens[4]));
		if(!author || !permlink) {
			return null;
		}
		return {author: author,permlink: permlink,transclude: transclude};
	};

	/*
Return the references of a piece of text that ask for the body of a Hive
post to be transcluded. The accepted forms are

	<<hivetransclude accountId permlink>>
	<<hivelink accountId permlink ... transclude ...>>

Each reference is returned as {author,permlink,key}.
*/
	exports.collectHivePostReferences = function(text) {
		var source = String(text === undefined || text === null ? "" : text),
			refs = [],
			seen = Object.create(null),
			add = function(author,permlink) {
				author = String(author || "").replace(/^@/,"");
				permlink = String(permlink || "").replace(/^@/,"");
				var key = exports.getHivePostKey(author,permlink);
				if(author && permlink && !seen[key]) {
					seen[key] = true;
					refs.push({author: author,permlink: permlink,key: key});
				}
			},
			match;
		var include = /<<hivetransclude\s+@?([^\s>"'=]+)\s+@?([^\s>"'=]+)[\s\S]*?>>/g;
		while((match = include.exec(source))) {
			add(match[1],match[2]);
		}
		var link = /<<hivelink\s+([\s\S]*?)>>/g;
		while((match = link.exec(source))) {
			var parsed = exports.parseHiveLinkCall(match[1]);
			if(parsed && parsed.transclude) {
				add(parsed.author,parsed.permlink);
			}
		}
		return refs;
	};

	/*
Collect the Hive post references that the transclusion chain of a
tiddler reaches, including the references of the tiddlers that it
transcludes transitively
*/
	exports.collectTiddlerHivePostReferences = function(wiki,title) {
		var refs = [],
			seenTitles = Object.create(null),
			seenRefs = Object.create(null),
			queue = [String(title || "")];
		while(queue.length) {
			var name = queue.shift();
			if(!name || seenTitles[name]) {
				continue;
			}
			seenTitles[name] = true;
			var tiddler = wiki.getTiddler(name);
			if(!tiddler) {
				continue;
			}
			var text = String(tiddler.fields.text || "");
			exports.collectHivePostReferences(text).forEach(function(ref) {
				if(!seenRefs[ref.key]) {
					seenRefs[ref.key] = true;
					refs.push(ref);
				}
			});
			exports.collectTranscludedTitles(text).forEach(function(candidate) {
				if(!seenTitles[candidate] && wiki.getTiddler(candidate)) {
					queue.push(candidate);
				}
			});
		}
		return refs;
	};

	/*
Collect the titles that the transclusion markup of a piece of text may
refer to. Both ordinary transclusions ({{Title}}) and filtered
transclusions ({{{Title}}}) are recognized, including the [[Title]]
titles of a filter expression.
*/
	exports.collectTranscludedTitles = function(text) {
		var source = String(text === undefined || text === null ? "" : text),
			titles = [],
			match,
			add = function(value) {
				value = String(value === undefined || value === null ? "" : value).trim();
				if(value && titles.indexOf(value) === -1) {
					titles.push(value);
				}
			};
		var triple = /\{\{\{([\s\S]*?)\}\}\}/g;
		while((match = triple.exec(source))) {
			var inner = match[1].trim();
			add(inner);
			var brackets = /\[\[([\s\S]+?)\]\]/g,bracket;
			while((bracket = brackets.exec(inner))) {
				add(bracket[1]);
			}
			inner.split(/[\s\[\]{}()|+!<>~]+/).forEach(add);
		}
		var double = /\{\{(?!\{)([^{}]*?)\}\}/g;
		while((match = double.exec(source))) {
			var ref = match[1].trim(),
				title = ref,
				template = title.indexOf("||");
			if(template !== -1) {
				title = title.slice(0,template).trim();
			}
			var field = title.indexOf("!!");
			if(field !== -1) {
				title = title.slice(0,field).trim();
			}
			var single = title.indexOf("|");
			if(single !== -1) {
				title = title.slice(0,single).trim();
			}
			if(title && title.charAt(0) !== "$" && title.charAt(0) !== "!") {
				add(title);
			}
		}
		var widget = /<\$transclude\b[^>]*\btiddler\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>/gi;
		while((match = widget.exec(source))) {
			add(match[2] || match[3] || match[4] || "");
		}
		var image = /\[img(?:\s+[^\]]*)?\[([^\]]+)\]\]/g;
		while((match = image.exec(source))) {
			add(match[1]);
		}
		return titles;
	};

	/*
Resolve the text of a tiddler by expanding the transclusions of its body,
including a chain of a tiddler that transcludes the next one. Returns
{title,text,isHtml,type,found}. isHtml is true when the tiddler itself is
text/html, or when the body of the tiddler consists only of transclusions
that resolve to an HTML tiddler. The caller can use that to load an HTML
application into the top frame instead of the story of the wiki.
*/
	exports.expandTiddlerTransclusions = function(wiki,title,options) {
		options = options || {};
		var posts = options.posts || {};
		var isHtmlType = function(type) {
			return /^text\/html\b/i.test(String(type || ""));
		};
		var resolveReference = function(inner,triple) {
			var result = [];
			if(triple) {
				var trimmed = inner.trim(),
					candidates = [];
				var add = function(value) {
					value = String(value || "").trim();
					if(value && candidates.indexOf(value) === -1) {
						candidates.push(value);
					}
				};
				add(trimmed);
				var bracket = /^\[\[([\s\S]+?)\]\]$/.exec(trimmed);
				if(bracket) {
					add(bracket[1]);
				}
				var brackets = /\[\[([\s\S]+?)\]\]/g,match;
				while((match = brackets.exec(trimmed))) {
					add(match[1]);
				}
				trimmed.split(/[\s\[\]{}()|+!<>~]+/).forEach(add);
				candidates.forEach(function(candidate) {
					if(wiki.getTiddler(candidate) && result.indexOf(candidate) === -1) {
						result.push(candidate);
					}
				});
			} else {
				var title = inner.trim(),
					template = title.indexOf("||");
				if(template !== -1) {
					title = title.slice(0,template).trim();
				}
				var field = title.indexOf("!!");
				if(field !== -1) {
					title = title.slice(0,field).trim();
				}
				var single = title.indexOf("|");
				if(single !== -1) {
					title = title.slice(0,single).trim();
				}
				if(title && title.charAt(0) !== "$" && title.charAt(0) !== "!" && wiki.getTiddler(title)) {
					result.push(title);
				}
			}
			return result;
		};
		var expand = function(name,stack) {
			var tiddler = wiki.getTiddler(String(name || ""));
			if(!tiddler) {
				return {title: name,text: "",isHtml: false,type: "",found: false};
			}
			if(stack.indexOf(name) !== -1) {
				return {title: name,text: "",isHtml: false,type: tiddler.fields.type || "text/vnd.tiddlywiki",found: true,cycle: true};
			}
			var nextStack = stack.concat([name]),
				type = String(tiddler.fields.type || "text/vnd.tiddlywiki"),
				ownHtml = isHtmlType(type),
				source = String(tiddler.fields.text || ""),
				referencedHtml = false;
			if(ownHtml) {
			// The body of an html tiddler is an application document,
			// not wikitext: it is kept as it is
				return {title: name,text: source,isHtml: true,type: type,found: true};
			}
			// Hive posts that are transcluded with the body mode of
			// hivelink are replaced by their body text first
			var hiveCall = /<<hivetransclude\s+@?([^\s>"'=]+)\s+@?([^\s>"'=]+)[\s\S]*?>>|<<hivelink\s+([\s\S]*?)>>/g;
			var withHive = source.replace(hiveCall,function(match,incAuthor,incPermlink,linkBody) {
				var ref = null;
				if(incAuthor) {
					ref = {author: incAuthor,permlink: incPermlink,transclude: true};
				} else {
					ref = exports.parseHiveLinkCall(linkBody);
					if(!ref || !ref.transclude) {
						return match;
					}
				}
				var post = posts[exports.getHivePostKey(ref.author,ref.permlink)];
				if(!post) {
					return match;
				}
				referencedHtml = referencedHtml || (post.isHtml !== undefined ? post.isHtml : isHtmlType(post.type));
				return String(post.text || post.body || "");
			});
			var pattern = /\{\{\{([\s\S]*?)\}\}\}|\{\{(?!\{)([^{}]*?)\}\}/g;
			var expanded = withHive.replace(pattern,function(match,triple,double) {
				var refs = resolveReference(triple !== undefined ? triple : double,triple !== undefined);
				if(!refs.length) {
					return match;
				}
				var output = "";
				refs.forEach(function(ref) {
					var child = expand(ref,nextStack);
					if(child.found && !child.cycle) {
						referencedHtml = referencedHtml || child.isHtml;
						output += child.text;
					} else if(child.cycle) {
						output += match;
					}
				});
				return output;
			});
			var outside = source
				.replace(/<<hivetransclude\s+[^>]*>>|<<hivelink\s+[\s\S]*?>>/g,function(match,linkBody) {
					if(!linkBody) {
						return "";
					}
					var parsed = exports.parseHiveLinkCall(linkBody);
					return parsed && parsed.transclude ? "" : match;
				})
				.replace(/\{\{\{[\s\S]*?\}\}\}|\{\{(?!\{)[^{}]*?\}\}/g,"").trim();
			return {
				title: name,
				text: expanded,
				isHtml: ownHtml || (referencedHtml && outside === ""),
				type: type,
				found: true
			};
		};
		return expand(title,[]);
	};

	/*
Select the replies that hold the requested tiddler and the tiddlers that
its transclusions depend on. The payload of a tiddler may be split over
several replies, so every part of a selected title is kept. Returns the
selected subset of the replies, in their original order.
*/
	exports.selectTiddlerReplies = function(replies,targetTitle) {
		var parts = Object.create(null),
			parseMetadata = function(reply) {
				var metadata = reply && reply.json_metadata;
				if(typeof metadata === "string") {
					try {
						metadata = JSON.parse(metadata);
					} catch(e) {
						metadata = null;
					}
				}
				return metadata && metadata.tw5 ? metadata.tw5 : null;
			};
		(replies || []).forEach(function(reply) {
			var tw5 = parseMetadata(reply);
			if(!exports.isTiddlerMetadata(tw5) || !tw5.title) {
				return;
			}
			var title = String(tw5.title);
			if(!parts[title]) {
				parts[title] = [];
			}
			parts[title].push(tw5);
		});
		var queue = [String(targetTitle || "")],
			included = Object.create(null);
		while(queue.length) {
			var title = queue.shift();
			if(!title || included[title]) {
				continue;
			}
			included[title] = true;
			var entries = (parts[title] || []).slice(0).sort(function(a,b) {
					return (a.part || 1) - (b.part || 1);
				}),
				text = entries.map(function(entry) {
					return entry.text || "";
				}).join("");
			exports.collectTranscludedTitles(text).forEach(function(candidate) {
				if(parts[candidate] && !included[candidate]) {
					queue.push(candidate);
				}
			});
		}
		return (replies || []).filter(function(reply) {
			var tw5 = parseMetadata(reply);
			return Boolean(tw5 && tw5.title && included[String(tw5.title)]);
		});
	};

})();
