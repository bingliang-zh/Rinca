# SearXNG Engine List

Companion to [`settings.yml`](./settings.yml). One line per engine: the value used
in the `engines:` list, its category, and a one-sentence description
(sourced from each engine module's official docstring in the pinned
`ghcr.io/searxng/searxng` image).

The default query from pi-web-access is `GET /search?q=...&format=json` with no
category parameter, so **only the general/web engines below are actually
queried** by default; the rest activate when their category is requested.

> Note: `google`, `bing`, `baidu` are `disabled: true` in the official
> defaults, so listing them by `name` alone does not enable them
> (deep-merge keeps the default). Effective state last verified 2026-09:
> 83 of 86 entries end up enabled.

## general / web (queried by default)

| name | 简介 |
| --- | --- |
| `google` | Google 网页搜索（metadata 抓 cola/HTML，无 API） |
| `google cse` | Google Custom Search Engine，官方默认 CSE，无需 key |
| `bing` | Bing 网页搜索（HTML 抓取，无 API） |
| `baidu` | 百度搜索（Chinese web results） |
| `startpage` | Startpage 匿名搜索代理（Google 结果 + 隐私定位） |
| `brave` | Brave Search 独立索引网页搜索 |
| `duckduckgo` | DuckDuckGo 网页搜索（多结果源聚合） |
| `wikipedia` | 维基百科文章搜索（多语言） |
| `lingva` | Lingva，Google Translate/DuckDuckGo 的隐私前端 |
| `dictzone` | Dictzone 词典/多语言词条 |
| `mymemory translated` | MyMemory 翻译 API 提供商 |
| `wikidata` | Wikidata 属性/实体搜索（结构化知识） |
| `currency` | DuckDuckGo 货币换算 answerer |
| `google cse images` | Google CSE 图片结果 |
| `startpage images` | Startpage 图片结果 |
| `bing images` | Bing 图片结果 |
| `brave.images` | Brave 图片结果 |
| `bing videos` | Bing 视频结果 |
| `brave.videos` | Brave 视频结果 |
| `google videos` | Google 视频结果 |
| `startpage news` | Startpage 新闻结果 |

## images

| name | 简介 |
| --- | --- |
| `artic` | 芝加哥艺术学院（Art Institute of Chicago）馆藏 |
| `devicons` | Devicons 开源图标库搜索 |
| `duckduckgo images` | DuckDuckGo 图片结果 |
| `flickr` | Flickr 照片搜索（无 API key 抓取） |
| `lucide` | Lucide 通用开版权图标集合 |
| `openverse` | Openverse（原 CC Search）开放创意图片 |
| `pexels` | Pexels 免费库存照片 |
| `pinterest` | Pinterest 图片搜索 |
| `unsplash` | Unsplash 免费高分辨率照片 |
| `wikicommons.images` | Wikimedia Commons 图片（1.2 亿+自由使用媒体） |

## videos

| name | 简介 |
| --- | --- |
| `dailymotion` | Dailymotion 视频搜索 |
| `duckduckgo videos` | DuckDuckGo 视频结果 |
| `sepiasearch` | SepiaSearch，PeerTube 联邦实例聚合搜索 |
| `vimeo` | Vimeo（官方 vimeo.com；模块无 API key） — 注：该条目名"vimeo"，category 为 videos |
| `wikicommons.videos` | Wikimedia Commons 视频 |
| `youtube` | YouTube 视频搜索（no-API 抓取版） |

## news

| name | 简介 |
| --- | --- |
| `bing news` | Bing 新闻结果 |
| `brave.news` | Brave 新闻结果 |
| `duckduckgo news` | DuckDuckGo 新闻结果 |
| `google news` | Google 新闻结果 |
| `reuters` | 路透社新闻 |
| `wikinews` | WikiNews 新闻条目 |

## it / code / q&a

| name | 简介 |
| --- | --- |
| `arch linux wiki` | Arch Linux 官方 Wiki 搜索 |
| `askubuntu` | Ask Ubuntu（StackExchange Q&A） |
| `docker hub` | Docker Hub 镜像搜索 |
| `gentoo` | Gentoo wiki（mediawiki） |
| `github` | GitHub 仓库/用户搜索 |
| `github code` | GitHub 代码搜索（完整 search syntax） |
| `hoogle` | Hoogle, Haskell 包函数搜索 |
| `mankier` | mankier 官方 man 手册全文搜索 |
| `mdn` | MDN Web Docs 搜索 |
| `pypi` | PyPI Python 包搜索 |
| `stackoverflow` | Stack Overflow（Stack Exchange API v2.3） |
| `superuser` | Super User（StackExchange Q&A） |

## science

| name | 简介 |
| --- | --- |
| `arxiv` | arXiv 预印本/开放获取学术文章库 |
| `google scholar` | Google Scholar 学术全文本检索 |
| `openairedatasets` | OpenAIRE 欧洲科研数据集 |
| `openairepublications` | OpenAIRE 欧洲科研出版物 |
| `pdbe` | PDBe 蛋白质数据欧洲银行（结构化分子数据） |
| `pubmed` | PubMed 3900 万+生物医学文献 |
| `semantic scholar` | Semantic Scholar AI 学术搜索 |

## music / radio

| name | 简介 |
| --- | --- |
| `bandcamp` | Bandcamp 音乐搜索 |
| `genius` | Genius 歌词/音乐知识点 |
| `mixcloud` | Mixcloud 音频节目 |
| `radio browser` | RadioBrowser 电台搜索（官方 station search API） |
| `soundcloud` | SoundCloud 音频 |
| `wikicommons.audio` | Wikimedia Commons 音频 |

## social media

| name | 简介 |
| --- | --- |
| `lemmy comments` | Lemmy（联邦 Reddit 替代）评论搜索 |
| `lemmy communities` | Lemmy 社区搜索 |
| `lemmy posts` | Lemmy 帖子搜索 |
| `lemmy users` | Lemmy 用户搜索 |
| `mastodon hashtags` | Mastodon 话题标签搜索 |
| `mastodon users` | Mastodon 用户搜索 |
| `tootfinder` | Tootfinder 联邦社交搜索 |

## files (torrents)

| name | 简介 |
| --- | --- |
| `bt4g` | BT4G 磁链索引（不存内容，元数据搜索） |
| `kickass` | Kickass Torrent（视频/音乐/文件） |
| `piratebay` | The Pirate Bay |
| `solidtorrents` | SolidTorrents 镜像索引 |
| `wikicommons.files` | Wikimedia Commons 任意文件 |

## map

| name | 简介 |
| --- | --- |
| `openstreetmap` | OSM 开放街图 |
| `photon` | Photon 地理编码（OSM 子集） |

## dictionaries

| name | 简介 |
| --- | --- |
| `etymonline` | Etymonline 词源词典（json_engine 抓取） |
| `wiktionary` | Wiktionary 多语言词典 |
| `wordnik` | Wordnik 英语词条/同义词 |

## other

| name | 简介 |
| --- | --- |
| `chefkoch` | Chefkoch 德国菜谱库 |
| `wttr.in` | wttr.in 天气查询 answerer |

---

*Total: 86 entries. Source of truth: `settings.yml` `engines:` list.*
