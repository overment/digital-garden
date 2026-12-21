# Third-party notices

## Wonderlands Garden compiler

The standalone renderer includes code from Wonderlands at revision
`8cce218579fd963f3c0b6008321071271c09c72f`.

Source: the Garden application module of that project.
Retained files include `compiler/**`, `search/pagefind-index.ts`, the public
parts of `artifact-response.ts`, the build manifest types, and the result type.
The extraction removes database, account, and Hono dependencies.

The following MIT license applies to that source.

```text
MIT License

Copyright (c) 2026 overment (https://overment.com)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Runtime dependencies

The renderer uses gray-matter 4.0.3, Pagefind 1.4.0, and Zod 4.6.7.
These packages use the MIT license. Package distributions retain their own
license notices. Pagefind generates the public search JavaScript and WebAssembly
artifacts.
