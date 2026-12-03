# Spec for Interactive Phase Portait Viewer

## Scope

This is a web based tool for interactively exploring phase portraits of audio file. It's to explore complexity in soundscape recording.
This is an example notebook https://colab.research.google.com/drive/1YaAtq9U6pgEJCaBh8xEKkfAWnA1GQAqX#scrollTo=dbae749b7cfeda14

## Features

- Sound file selector
 - Select from several (large) wav files
 - Choose a window within the wav file
- Feature selector
 - Options
  - Raw audio
  - RMS
- Sample rate
 - Change the speed of visualisation
- Visualiser
 - 2d or 3d, depending on dimensionality analysis
 - Show and X-Y(-Z) plot of t most recent values, with time delay for the non-X axes
 - automatic scaling
- Delay
 - the time delay d
 - initial suggestion from mutual information (see collab notebook)
- Window size
 - the value t

## Technical requirements

- Should run in Chromium-based browsers
- Written in javascript

