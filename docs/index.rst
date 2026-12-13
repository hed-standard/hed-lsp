HED VS Code extension
=====================


.. sidebar:: Quick links

   * `HED homepage <https://www.hedtags.org/>`_

   * `HED resources <https://www.hedtags.org/hed-resources>`_

   * `HED vocabularies <https://www.hedtags.org/hed-schema-browser>`_

   * `HED online tools <https://hedtools.org/hed/>`_

   * `HED organization <https://github.com/hed-standard/>`_

   * `HED specification <https://www.hedtags.org/hed-specification>`_

**HED Annotation Tools** is a VS Code extension for writing
`Hierarchical Event Descriptors (HED) <https://www.hedtags.org/>`_ annotations.
It checks the HED in your Brain Imaging Data Structure (BIDS) sidecars and event files as you type,
and helps you find the right tag.

* **Catch mistakes as you type**: invalid tags are underlined, with the reason and a fix
* **Find the right tag**: type a tag or a plain word (``home``) and pick from the suggestions (``Building``)
* **Fix with one click**: replace an unknown word with the tag HED suggests
* **Read about any tag**: hover to see its description and where it sits in HED
* **Jump to definitions**: from ``Def/Name`` to its ``Definition/Name``

Get started in three steps
--------------------------

1. :doc:`Install <installation>` **HED Annotation Tools** in VS Code.
2. Open the folder of a BIDS dataset.
3. Open an events sidecar (``*_events.json``) and start typing in a ``HED`` value.

The :doc:`quickstart` walks through it with an example.

.. toctree::
   :maxdepth: 1
   :caption: User guide

   Installation <installation>
   Quickstart <quickstart>
   Using the extension <user_guide>
   Choosing an engine <engines_and_semantic_search>
   Troubleshooting and FAQ <troubleshooting>
   Command line and HTTP engine <tools>

.. toctree::
   :maxdepth: 1
   :caption: For developers

   Architecture <architecture>
   Completion <completion>
   Semantic search internals <semantic-search>
   Engine modes and privacy <engine-modes>
   HTTP daemon <daemon>
   Deploying on hedtools <deployment-hedtools>
   Extending <extending>
   Changelog <https://github.com/hed-standard/hed-lsp/blob/main/CHANGELOG.md>


Indices and tables
==================

* :ref:`genindex`
* :ref:`search`
