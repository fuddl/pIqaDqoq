const cheerio = require('gulp-cheerio');
const fontmin = require('gulp-fontmin');
const gulp = require('gulp');
const iconfont = require('gulp-iconfont');
const pug = require('gulp-pug');
const svg2png = require('gulp-svg2png');
const svgo = require('gulp-svgo');
const Table = require('cli-table3');
const { PassThrough, Transform } = require('stream');
const ttf2eot = require('ttf2eot');
const ttf2woff = require('ttf2woff');
const { addKerning } = require('./kerning');

// Helper function to resize SVGs for PNG conversion
function resizeForPng($, file) {
  let $svg = $('svg');
  $svg.attr({ height: 500, width: 500, preserveAspectRatio: 'xMidYMid' });
}

// Helper function to clean up SVGs coming from Figma
function cleanUpFigmaSVG($, file) {
  $('use').each(function() {
    let $use = $(this);
    let transform = $use.attr('transform');
    let selector = $use.attr('xlink:href');
    let $target = $(selector);

    $target.attr('transform', transform);
    $use.replaceWith($target);
  });

  $('[figma\\:type]').removeAttr('figma:type');
  $('[fill="#FFFFFF"]').remove();
}

// Adds kerning to the generated .ttf and derives the web formats from it
function kernAndConvert() {
  return new Transform({
    objectMode: true,
    async transform(file, encoding, done) {
      try {
        const chunks = [];
        // gulp-iconfont emits legacy streams, which aren't async iterable themselves
        const contents = file.contents.on('error', done).pipe(new PassThrough());
        for await (const chunk of contents) chunks.push(chunk);
        const ttf = addKerning(Buffer.concat(chunks));
        file.contents = ttf;
        // The converters modify their input, so hand each one its own copy
        const output = {
          '.ttf': ttf,
          '.woff': ttf2woff(new Uint8Array(ttf)).buffer,
          '.eot': ttf2eot(new Uint8Array(ttf)).buffer,
        };
        Object.keys(output).forEach(extname => {
          const converted = file.clone();
          converted.extname = extname;
          converted.contents = Buffer.from(output[extname]);
          this.push(converted);
        });
        done();
      } catch (error) {
        done(error);
      }
    }
  });
}

// Build task
function build() {
  let glyphList = [];
  let options = {
    fontName: 'DIn pIqaD',
    prependUnicode: true,
    ascent: 588.235,
    descent: 235.294,
    fontHeight: 1000,
    formats: ['ttf'], // other formats are derived after kerning
  };

  let svgoPlugins = [
    { transformsWithOnePath: true, removeEditorsNSData: true, removeDesc: true, removeTitle: true, collapseGroups: true }
  ];

  return gulp.src('svg/*.svg')
    .pipe(cheerio(cleanUpFigmaSVG))
    .pipe(svgo({ plugins: svgoPlugins }))
    .pipe(gulp.dest('processed-svg'))
    .pipe(iconfont(options))
    .on('glyphs', (glyphs, options) => {
      console.log(`Create font "${options.fontName}"`);
      let table = new Table({ head: ['NAME', 'UNICODE'] });
      
      glyphs.forEach(glyph => {
        table.push([glyph.name, glyph.unicode[0]]);
        glyphList.push([glyph.name, glyph.unicode[0]]);
      });

      console.log(table.toString());

      let pugOpts = { locals: { glyphs: glyphList } };
      gulp.src('demo.pug').pipe(pug(pugOpts)).pipe(gulp.dest('demo'));
    })
    .pipe(kernAndConvert())
    .pipe(gulp.dest('dist'))
    .on('end', () => {
      gulp.src('svg/*.svg')
        .pipe(cheerio(resizeForPng))
        .pipe(svg2png())
        .pipe(gulp.dest('./png'));
    });
}

// Watch task
function watch() {
  gulp.watch('svg/*.svg', build);
  gulp.watch('demo.pug', build);
}

// Default task
exports.default = gulp.series(build, watch);
