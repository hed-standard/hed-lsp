HED language server
===================


.. sidebar:: Quick links

   * `HED homepage <https://www.hedtags.org/>`_

   * `HED resources <https://www.hedtags.org/hed-resources>`_

   * `HED vocabularies <https://www.hedtags.org/hed-schema-browser>`_

   * `HED online tools <https://hedtools.org/hed/>`_

   * `HED organization <https://github.com/hed-standard/>`_

   * `HED specification <https://www.hedtags.org/hed-specification>`_

The HED language server brings HED annotation into the editor.
Its VS Code extension, **HED Annotation Tools**, checks the
`Hierarchical Event Descriptors (HED) <https://www.hedtags.org/>`_ strings
in Brain Imaging Data Structure (BIDS) sidecars and event files as you type,
and suggests tags by name and by meaning.

* **Validation**: errors and warnings from the official HED validator, inline as you type
* **Autocomplete**: tags from the HED hierarchy, plus semantic suggestions for plain words (``home`` suggests ``Building``)
* **Quick Fixes and hover**: replacements for an unknown tag, and tag documentation on hover
* **Definitions**: Go to Definition from ``Def/Name`` to ``Definition/Name``
* **Your choice of engine**: the public HED engine, a model on your own computer, or your own server

Install **HED Annotation Tools** from the
`VS Code Marketplace <https://marketplace.visualstudio.com/items?itemName=neuromechanist.hed-lsp>`_
or `Open VSX <https://open-vsx.org/extension/neuromechanist/hed-lsp>`_,
then follow the :doc:`quickstart`.

Using the HED language server
-----------------------------

.. toctree::
   :maxdepth: 1

   Quickstart <quickstart>
   User guide <user_guide>
   Engines and semantic search <engines_and_semantic_search>
   Command line and HTTP engine <tools>

Developer documentation
-----------------------

.. toctree::
   :maxdepth: 1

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
