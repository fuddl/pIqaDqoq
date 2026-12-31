const opentype = require('opentype.js');

// Load your font
opentype.load('./dist/DIn pIqaD.ttf', function(err, font) {
    if (err) {
        console.error('Font could not be loaded: ' + err);
    } else {
        console.debug(font)
        setKerningValue(font, 'A', 'V', -100); // Adjusting kerning
        
        // Save the modified font
        const modifiedFontArrayBuffer = font.toArrayBuffer();
        require('fs').writeFileSync('./test.ttf', Buffer.from(modifiedFontArrayBuffer));
    }
});
